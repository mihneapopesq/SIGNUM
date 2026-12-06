/**
 * SIGNUM 2080 — Biometrics & Signal Processing Engine
 * Pure ES6 Module (Zero DOM dependencies — runs in Node.js, Browser & Cloudflare Edge)
 */

export function analyzeSession(payload) {
  const { pass1 = [], pass2 = [], nodes = [], shiftedNode = null } = payload;

  if (pass1.length < 10 || pass2.length < 10) {
    return buildErrorResult("Date insuficiente pentru analiză kinematică.");
  }

  // 1. Extragere kinematică (viteză, accelerație, jerk, curbură, dt)
  const kin1 = extractKinematics(pass1);
  const kin2 = extractKinematics(pass2);

  // 2. Calculul celor 6 metrici
  const fitts = evaluateFittsLaw(kin1, kin2, nodes);
  const twoThirds = evaluateTwoThirdsLaw(kin1, kin2);
  const jerk = evaluateJerkAndTremor(kin1, kin2);
  const pressure = evaluatePressure(pass1, pass2);
  const reflex = evaluatePerturbationReflex(pass2, kin2, shiftedNode);
  const invariance = evaluateInvarianceAndPolling(kin1, kin2, shiftedNode);

  // 3. Ponderare dinamică în funcție de senzor (Mouse/iOS vs Wacom Pen)
  const weights = pressure.active
    ? { fitts: 0.16, twoThirds: 0.16, jerk: 0.15, pressure: 0.15, reflex: 0.24, invariance: 0.14 }
    : { fitts: 0.20, twoThirds: 0.20, jerk: 0.18, pressure: 0.00, reflex: 0.26, invariance: 0.16 };

  let overallScore = Math.round(
    fitts.score * weights.fitts +
    twoThirds.score * weights.twoThirds +
    jerk.score * weights.jerk +
    pressure.score * weights.pressure +
    reflex.score * weights.reflex +
    invariance.score * weights.invariance
  );

  // Penalizare compusă pentru boți parametrici (traseu prea neted + ceas regulat)
  const dtsAll = [...kin1, ...kin2].map(s => s.dt).filter(dt => dt > 1 && dt < 80);
  const dtIqrAll = dtsAll.length >= 4 ? quantile(dtsAll, 0.75) - quantile(dtsAll, 0.25) : 0;
  if (jerk.score <= 35 && dtIqrAll < 0.5) {
    overallScore = Math.max(0, overallScore - 22);
  }

  // Penalizare dură pentru clonare geometrică pre-perturbație (Pas 1 ≈ Pas 2 la indigo)
  if (invariance.cloned) {
    overallScore = Math.min(Math.max(0, overallScore - 25), 48);
  }

  // Praguri de decizie (include zona tampon RETRY pentru cazuri ambigue)
  let verdict = "BOT";
  if (overallScore >= 70 && reflex.score >= 45 && !invariance.cloned) {
    verdict = "HUMAN";
  } else if (overallScore >= 52 && reflex.score >= 35 && !invariance.cloned) {
    verdict = "RETRY";
  }

  return {
    verdict,
    isHuman: verdict === "HUMAN",
    overallScore,
    sensorMode: pressure.active
      ? `${pass1[0]?.pointerType || "pen"} (pressure active)`
      : `${pass1[0]?.pointerType || "mouse"} (pressure fallback)`,
    metrics: {
      fittsLaw: fitts,
      twoThirdsLaw: twoThirds,
      jerkBio: jerk,
      pressureDynamics: pressure,
      perturbationReflex: reflex,
      invarianceAndPolling: invariance
    }
  };
}

function extractKinematics(points) {
  const samples = [];

  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const dt = Math.max(p1.t - p0.t, 0.5);
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const dist = Math.hypot(dx, dy);
    const v = dist / dt;
    const angle = Math.atan2(dy, dx);

    samples.push({
      x: p1.x, y: p1.y, t: p1.t, dt, dist, v,
      vx: dx / dt, vy: dy / dt, angle,
      pressure: p1.pressure ?? 0.5
    });
  }

  for (let i = 1; i < samples.length; i++) {
    const s0 = samples[i - 1];
    const s1 = samples[i];
    s1.a = (s1.v - s0.v) / s1.dt;

    // Curbura Menger pe fereastra (i-2, i, i+2) — rezistă la cuantizarea în pixeli
    if (i >= 2 && i < samples.length - 2) {
      const a = samples[i - 2], b = samples[i], c = samples[i + 2];
      const ab = Math.hypot(b.x - a.x, b.y - a.y);
      const bc = Math.hypot(c.x - b.x, c.y - b.y);
      const ac = Math.hypot(c.x - a.x, c.y - a.y);
      const area2 = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
      s1.curvature = (ab * bc * ac) > 1e-4 ? (2 * area2) / (ab * bc * ac) : 0;
    } else {
      s1.curvature = 0;
    }
    s1.radius = s1.curvature > 0.0005 ? Math.min(1 / s1.curvature, 2000) : 2000;
  }

  for (let i = 2; i < samples.length; i++) {
    samples[i].jerk = (samples[i].a - samples[i - 1].a) / samples[i].dt;
  }

  return samples;
}

function evaluateFittsLaw(kin1, kin2, nodes) {
  const all = [...kin1, ...kin2];
  const speeds = all.map(s => s.v).filter(v => v > 0.01);
  if (speeds.length < 5) return { score: 20, passed: false, raw: "no motion" };

  const cruiseSpeed = quantile(speeds, 0.80);
  const nearNodeSpeeds = [];

  for (const s of all) {
    const minDistToNode = Math.min(...nodes.map(n => Math.hypot(s.x - n.x, s.y - n.y)));
    if (minDistToNode < 28) nearNodeSpeeds.push(s.v);
  }

  const approachSpeed = nearNodeSpeeds.length > 0 ? mean(nearNodeSpeeds) : cruiseSpeed;
  const decelerationRatio = cruiseSpeed / Math.max(approachSpeed, 0.01);

  let score = 0;
  if (decelerationRatio >= 1.25 && decelerationRatio <= 6.0) {
    score = clamp(Math.round(70 + (decelerationRatio - 1.25) * 16), 70, 98);
  } else if (decelerationRatio >= 1.12 && decelerationRatio < 1.25) {
    score = clamp(Math.round(58 + (decelerationRatio - 1.12) * 90), 58, 70);
  } else if (decelerationRatio < 1.12) {
    score = 18;
  } else {
    score = 65;
  }

  // Asimetria vitezei pe segmente (anti-clopot simetric cosinus)
  const segPeaks = [];
  if (nodes.length >= 2 && kin1.length >= 10) {
    const nodeIdx = [];
    let searchFrom = 0;
    for (const n of nodes) {
      let bestI = searchFrom, bestD = Infinity;
      for (let i = searchFrom; i < kin1.length; i++) {
        const d = Math.hypot(kin1[i].x - n.x, kin1[i].y - n.y);
        if (d < bestD) { bestD = d; bestI = i; }
      }
      nodeIdx.push(bestI);
      searchFrom = bestI;
    }

    for (let s = 0; s < nodeIdx.length - 1; s++) {
      const a = nodeIdx[s], b = nodeIdx[s + 1];
      if (b - a < 5) continue;
      const dur = kin1[b].t - kin1[a].t;
      if (dur <= 20) continue;
      let peakI = a;
      for (let i = a + 1; i <= b; i++) {
        if (kin1[i].v > kin1[peakI].v) peakI = i;
      }
      segPeaks.push((kin1[peakI].t - kin1[a].t) / dur);
    }
  }

  let symBell = false;
  let peakInfo = "";
  if (segPeaks.length >= 2) {
    const avgPeak = mean(segPeaks);
    const peakStd = stdDev(segPeaks);
    peakInfo = ` | peak:${Math.round(avgPeak * 100)}%`;
    // Clopot sintetic perfect simetric (vârf fix la ~50% pe toate segmentele)
    if (Math.abs(avgPeak - 0.5) < 0.04 && peakStd < 0.04) {
      symBell = true;
      score = Math.min(score, 38);
    }
  }

  return {
    score,
    passed: score >= 60,
    raw: `decelRatio: ${decelerationRatio.toFixed(2)}x${peakInfo}${symBell ? " (sym!)" : ""}`
  };
}

function evaluateTwoThirdsLaw(kin1, kin2) {
  const valid = [...kin1, ...kin2].filter(
    s => s.radius !== undefined && s.radius > 4 && s.radius < 850 && s.v > 0.04
  );

  if (valid.length < 5) {
    return { score: 22, passed: false, raw: "no anatomical curvature" };
  }

  const rThird = valid.map(s => Math.cbrt(s.radius));
  const vList = valid.map(s => s.v);
  const rPearson = pearsonCorrelation(rThird, vList);

  const score = clamp(Math.round(((rPearson + 0.15) / 0.70) * 100), 15, 99);

  return {
    score,
    passed: score >= 60,
    raw: `r=${rPearson.toFixed(2)}`
  };
}

function evaluateJerkAndTremor(kin1, kin2) {
  const valid = [...kin1, ...kin2].filter(s => s.jerk !== undefined && !Number.isNaN(s.jerk));
  if (valid.length < 5) return { score: 30, passed: false, raw: "n/a" };

  const absJerks = valid.map(s => Math.abs(s.jerk));
  const cv = stdDev(absJerks) / Math.max(mean(absJerks), 0.0001);

  let signFlips = 0;
  for (let i = 1; i < valid.length; i++) {
    if (Math.sign(valid[i].jerk) !== Math.sign(valid[i - 1].jerk)) signFlips++;
  }
  const flipRate = signFlips / (valid.length - 1);

  let score = 85;
  if (cv < 0.25) {
    score = 20;
  } else if (flipRate > 0.82 && cv > 1.8) {
    score = 28;
  } else if (flipRate < 0.28) {
    // Traseu prea neted / parametric fără micro-schimbări naturale de jerk
    score = 32;
  } else if (cv > 4.2) {
    score = 45;
  } else {
    score = clamp(Math.round(95 - Math.abs(cv - 1.1) * 16), 65, 98);
  }

  return {
    score,
    passed: score >= 60,
    raw: `jerkCV:${cv.toFixed(2)} | flip:${Math.round(flipRate * 100)}%`
  };
}

function evaluatePressure(pass1, pass2) {
  const cleanPass = (pts) => pts
    .map(p => (typeof p.pressure === "number" && !Number.isNaN(p.pressure) ? p.pressure : 0.5))
    .filter(v => v > 0.001 && v <= 1.0);

  const p1 = cleanPass(pass1);
  const p2 = cleanPass(pass2);
  const pressures = [...p1, ...p2];

  if (pressures.length < 4) {
    return {
      active: false,
      score: 0,
      passed: true,
      raw: "N/A (static sensor)"
    };
  }

  const pRange = Math.max(...pressures) - Math.min(...pressures);
  const uniqueLevels = new Set(pressures.map(v => Math.round(v * 100))).size;

  // Senzor static (mouse/trackpad/touch fără forță variabilă sau doar artefacte la 0)
  if (pRange < 0.025 || uniqueLevels < 4) {
    return {
      active: false,
      score: 0,
      passed: true,
      raw: `N/A (static ${mean(pressures).toFixed(2)})`
    };
  }

  const pStd = stdDev(pressures);

  // Continuitate temporală (autocorelație lag-1 + rugozitate) pe eșantionare densă:
  // presiunea umană evoluează lin (r1 mare), pe când Math.random() sare haotic (r1 ≈ 0, rough > 1.0)
  const prevVals = [];
  const nextVals = [];
  const absDiffs = [];
  for (const series of [p1, p2]) {
    for (let i = 1; i < series.length; i++) {
      prevVals.push(series[i - 1]);
      nextVals.push(series[i]);
      absDiffs.push(Math.abs(series[i] - series[i - 1]));
    }
  }

  const r1 = prevVals.length >= 6 ? pearsonCorrelation(prevVals, nextVals) : 0.6;
  const roughness = pStd > 1e-4 && absDiffs.length > 0 ? mean(absDiffs) / pStd : 0;

  if (pressures.length >= 40 && (r1 < 0.25 || roughness > 1.0)) {
    return {
      active: true,
      score: 20,
      passed: false,
      raw: `synthetic noise (r1:${r1.toFixed(2)} | std:${pStd.toFixed(3)})`
    };
  }

  const baseScore = clamp(Math.round(50 + pStd * 240), 40, 99);
  const smoothnessBonus = pressures.length >= 40 && r1 >= 0.6 ? 5 : 0;
  const score = clamp(baseScore + smoothnessBonus, 40, 99);

  return {
    active: true,
    score,
    passed: score >= 60,
    raw: `std:${pStd.toFixed(3)} | r1:${r1.toFixed(2)}`
  };
}

function evaluatePerturbationReflex(pass2, kin2, shiftedNode) {
  if (!shiftedNode || !shiftedNode.perturbationTime) {
    return { score: 50, passed: false, raw: "no perturbation" };
  }

  const t0 = shiftedNode.perturbationTime;
  const postPoints = kin2.filter(s => s.t >= t0);
  if (postPoints.length < 4) return { score: 25, passed: false, raw: "too fast" };

  // 1. Înghețare artificială (sleep sau pauză inferență Vision LLM) doar înainte de atingerea noii ținte
  const preArrivalPoints = [];
  for (const s of postPoints) {
    if (Math.hypot(s.x - shiftedNode.newX, s.y - shiftedNode.newY) < 34) break;
    if (s.t - t0 <= 2500) preArrivalPoints.push(s);
  }
  const freezeDuration = preArrivalPoints.filter(s => s.v < 0.035).reduce((acc, s) => acc + s.dt, 0);
  const maxInferenceGap = preArrivalPoints.reduce((mx, s) => Math.max(mx, s.dt), 0);
  if (freezeDuration > 160 || maxInferenceGap > 280) {
    const ms = Math.round(Math.max(freezeDuration, maxInferenceGap));
    return { score: 22, passed: false, raw: `artificial freeze (${ms}ms)` };
  }

  // 2. Verificare atingere țintă nouă
  const reachedNewTarget = postPoints.some(s => Math.hypot(s.x - shiftedNode.newX, s.y - shiftedNode.newY) < 45);
  if (!reachedNewTarget) return { score: 20, passed: false, raw: "target missed" };

  // Vectorul unitar al saltului (old -> new) și proiecția vitezei de dinainte de t0
  const shX = shiftedNode.newX - shiftedNode.oldX;
  const shY = shiftedNode.newY - shiftedNode.oldY;
  const shMag = Math.hypot(shX, shY) || 1;
  const suX = shX / shMag, suY = shY / shMag;

  const prePoints = kin2.filter(s => s.t < t0 && s.t >= t0 - 120);
  const preProj = prePoints.length > 0 ? mean(prePoints.map(p => p.vx * suX + p.vy * suY)) : 0;

  // 3. Momentul real al virajului: creștere clară a vitezei pe direcția saltului
  let reactionLatency = null;
  let streak = 0;
  let candidate = null;

  for (let i = 1; i < postPoints.length; i++) {
    const curr = postPoints[i];
    const elapsed = curr.t - t0;
    const proj = curr.vx * suX + curr.vy * suY;
    const dNewPrev = Math.hypot(postPoints[i - 1].x - shiftedNode.newX, postPoints[i - 1].y - shiftedNode.newY);
    const dNewCurr = Math.hypot(curr.x - shiftedNode.newX, curr.y - shiftedNode.newY);

    if (proj > preProj + 0.08 && dNewCurr < dNewPrev - 0.3) {
      if (streak === 0) candidate = elapsed;
      streak++;
      if (streak >= 2 || elapsed >= 75) {
        reactionLatency = candidate;
        break;
      }
    } else {
      streak = 0;
    }
  }

  // Fallback pentru salt pe direcția în care degetul/cursorul mergea deja
  if (reactionLatency === null) {
    const hitPt = postPoints.find(s => Math.hypot(s.x - shiftedNode.newX, s.y - shiftedNode.newY) < 45);
    const hitTime = hitPt ? hitPt.t - t0 : 0;
    const score = hitTime >= 80 ? 82 : 45;
    return {
      score,
      passed: score >= 60,
      raw: `${Math.round(hitTime)}ms (inline shift)`
    };
  }

  // 4. Overshoot (inerție spre vechea poziție în primele 140ms)
  const earlySamples = postPoints.filter(s => s.t - t0 <= 140);
  let hasOvershoot = false;
  if (earlySamples.length >= 2) {
    const dStart = Math.hypot(earlySamples[0].x - shiftedNode.oldX, earlySamples[0].y - shiftedNode.oldY);
    const dEnd = Math.hypot(earlySamples[earlySamples.length - 1].x - shiftedNode.oldX, earlySamples[earlySamples.length - 1].y - shiftedNode.oldY);
    hasOvershoot = dEnd < dStart || earlySamples.some(s => Math.hypot(s.x - shiftedNode.oldX, s.y - shiftedNode.oldY) < 28);
  }

  let score = 0;
  if (reactionLatency < 55 && !hasOvershoot) score = 12;      // Bot instant fără inerție
  else if (reactionLatency < 55 && hasOvershoot) score = 62;  // Om rapid cu inerție reală
  else if (reactionLatency <= 700) score = hasOvershoot ? 95 : 82;
  else if (reactionLatency <= 1050) score = 72;
  else score = 45;

  return {
    score,
    passed: score >= 60,
    raw: `${Math.round(reactionLatency)}ms | overshoot:${hasOvershoot ? "yes" : "no"}`
  };
}

function evaluateInvarianceAndPolling(kin1, kin2, shiftedNode) {
  const dts = [...kin1, ...kin2].map(s => s.dt).filter(dt => dt > 1 && dt < 80);
  const dtIqr = dts.length >= 4 ? quantile(dts, 0.75) - quantile(dts, 0.25) : 0;

  const v1 = mean(kin1.map(s => s.v));
  const v2 = mean(kin2.map(s => s.v));
  const speedRatio = Math.min(v1, v2) / Math.max(v1, v2, 0.001);

  // Compară Pas 1 și Pas 2 DOAR înainte de perturbație (detectează clonarea la indigo)
  const preKin2 = shiftedNode?.perturbationTime
    ? kin2.filter(s => s.t < shiftedNode.perturbationTime)
    : kin2.slice(0, Math.floor(kin2.length * 0.45));
  const preN = Math.min(kin1.length, preKin2.length);

  let preDiffSum = 0;
  for (let i = 0; i < preN; i++) {
    preDiffSum += Math.hypot(kin1[i].x - preKin2[i].x, kin1[i].y - preKin2[i].y);
  }
  const prePathDiff = preN >= 4 ? preDiffSum / preN : 15;
  const cloned = preN >= 4 && prePathDiff < 4.5;

  // Pe iOS/Safari polling-ul e blocat la 60/120Hz (dtIQR ≈ 0), dar traseul uman variază clar (> 10px)
  const pollingScore = (dtIqr < 0.25 && prePathDiff < 10)
    ? 0
    : (dtIqr < 1.0 ? 74 : clamp(Math.round(66 + dtIqr * 5.5), 66, 96));

  let consistencyScore = 85;
  if (cloned || speedRatio > 0.995) {
    consistencyScore = 10;
  } else if (speedRatio >= 0.55) {
    consistencyScore = 90;
  } else {
    consistencyScore = 70;
  }

  const score = Math.round(pollingScore * 0.55 + consistencyScore * 0.45);
  return {
    score,
    passed: score >= 60 && !cloned,
    cloned,
    raw: `dtIQR:${dtIqr.toFixed(1)}ms | sim:${Math.round(speedRatio * 100)}% | preDiff:${prePathDiff.toFixed(1)}px`
  };
}
function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return Math.sqrt(arr.reduce((sum, val) => sum + (val - m) ** 2, 0) / arr.length);
}

function quantile(arr, q) {
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function pearsonCorrelation(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return 0;
  const mx = mean(x);
  const my = mean(y);
  let num = 0, denX = 0, denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den === 0 ? 0 : num / den;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function buildErrorResult(reason) {
  return { verdict: "BOT", isHuman: false, overallScore: 0, error: reason, metrics: {} };
}