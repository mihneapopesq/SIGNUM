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
  const invariance = evaluateInvarianceAndPolling(kin1, kin2);

  // 3. Ponderare dinamică în funcție de senzor (Mouse/iOS vs Wacom Pen)
  const weights = pressure.active
    ? { fitts: 0.16, twoThirds: 0.16, jerk: 0.15, pressure: 0.15, reflex: 0.24, invariance: 0.14 }
    : { fitts: 0.20, twoThirds: 0.20, jerk: 0.18, pressure: 0.00, reflex: 0.26, invariance: 0.16 };

  const overallScore = Math.round(
    fitts.score * weights.fitts +
    twoThirds.score * weights.twoThirds +
    jerk.score * weights.jerk +
    pressure.score * weights.pressure +
    reflex.score * weights.reflex +
    invariance.score * weights.invariance
  );

  // Praguri de decizie (include zona tampon RETRY pentru cazuri ambigue)
  let verdict = "BOT";
  if (overallScore >= 70 && reflex.score >= 45) {
    verdict = "HUMAN";
  } else if (overallScore >= 52 && reflex.score >= 35) {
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
      x: p1.x,
      y: p1.y,
      t: p1.t,
      dt,
      dist,
      v,
      vx: dx / dt,
      vy: dy / dt,
      angle,
      pressure: p1.pressure ?? 0.5
    });
  }

  for (let i = 1; i < samples.length; i++) {
    const s0 = samples[i - 1];
    const s1 = samples[i];
    s1.a = (s1.v - s0.v) / s1.dt;

    let dAngle = s1.angle - s0.angle;
    while (dAngle > Math.PI) dAngle -= 2 * Math.PI;
    while (dAngle < -Math.PI) dAngle += 2 * Math.PI;

    s1.omega = Math.abs(dAngle) / s1.dt;
    s1.curvature = s1.dist > 0.2 ? Math.abs(dAngle) / s1.dist : 0;
    s1.radius = s1.curvature > 0.0001 ? Math.min(1 / s1.curvature, 2000) : 2000;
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
    if (minDistToNode < 28) {
      nearNodeSpeeds.push(s.v);
    }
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

  return {
    score,
    passed: score >= 60,
    raw: `decelRatio: ${decelerationRatio.toFixed(2)}x`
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
  const pressures = [...pass1, ...pass2].map(p => p.pressure ?? 0.5);
  const pRange = Math.max(...pressures) - Math.min(...pressures);

  if (pRange < 0.015) {
    return {
      active: false,
      score: 0,
      passed: true,
      raw: "N/A (static sensor)"
    };
  }

  const pStd = stdDev(pressures);
  const score = clamp(Math.round(50 + pStd * 240), 40, 99);

  return {
    active: true,
    score,
    passed: score >= 60,
    raw: `std: ${pStd.toFixed(3)}`
  };
}

function evaluatePerturbationReflex(pass2, kin2, shiftedNode) {
  if (!shiftedNode || !shiftedNode.perturbationTime) {
    return { score: 50, passed: false, raw: "no perturbation" };
  }

  const t0 = shiftedNode.perturbationTime;
  const postPoints = kin2.filter(s => s.t >= t0);

  if (postPoints.length < 4) {
    return { score: 25, passed: false, raw: "too fast" };
  }

  // 1. Detectăm înghețarea artificială (sleep() injectat de bot)
  // Verificăm DOAR înainte să atingă ținta nouă (ca oprirea naturală a omului pe nod să nu fie fals-pozitiv!)
  const preArrivalPoints = [];
  for (const s of postPoints) {
    if (Math.hypot(s.x - shiftedNode.newX, s.y - shiftedNode.newY) < 34) break;
    if (s.t - t0 <= 320) preArrivalPoints.push(s);
  }
  const freezeDuration = preArrivalPoints
    .filter(s => s.v < 0.012)
    .reduce((acc, s) => acc + s.dt, 0);
  if (freezeDuration > 130) {
    return { score: 22, passed: false, raw: `artificial freeze (${Math.round(freezeDuration)}ms)` };
  }

  // 2. Verificăm dacă utilizatorul a ajuns în raza noii ținte (45px)
  const reachedNewTarget = postPoints.some(
    s => Math.hypot(s.x - shiftedNode.newX, s.y - shiftedNode.newY) < 45
  );
  if (!reachedNewTarget) {
    return { score: 20, passed: false, raw: "target missed" };
  }

  // Direcția medie a mișcării chiar ÎNAINTE de perturbație
  const prePoints = kin2.filter(s => s.t < t0 && s.t >= t0 - 120);
  const preVx = prePoints.length > 0 ? mean(prePoints.map(p => p.vx)) : 0;
  const preVy = prePoints.length > 0 ? mean(prePoints.map(p => p.vy)) : 0;
  const preMag = Math.hypot(preVx, preVy) || 1;

  // 3. Detectăm momentul real al virajului spre noua țintă
  let reactionLatency = null;
  let fastTurnStreak = 0;
  let fastCandidate = null;

  for (let i = 1; i < postPoints.length; i++) {
    const prev = postPoints[i - 1];
    const curr = postPoints[i];
    const elapsed = prev.t - t0;

    const stepX = curr.x - prev.x;
    const stepY = curr.y - prev.y;
    const stepMag = Math.hypot(stepX, stepY);
    if (stepMag < 0.4) continue;

    const dNewPrev = Math.hypot(prev.x - shiftedNode.newX, prev.y - shiftedNode.newY);
    const dNewCurr = Math.hypot(curr.x - shiftedNode.newX, curr.y - shiftedNode.newY);
    const dOldPrev = Math.hypot(prev.x - shiftedNode.oldX, prev.y - shiftedNode.oldY);
    const dOldCurr = Math.hypot(curr.x - shiftedNode.oldX, curr.y - shiftedNode.oldY);

    const cosChange = prePoints.length > 0
      ? (stepX * preVx + stepY * preVy) / (stepMag * preMag)
      : 0;

    const turnedTowardNew = (cosChange < 0.88 || dOldCurr > dOldPrev + 0.3) && dNewCurr < dNewPrev - 0.3;

    if (turnedTowardNew) {
      if (elapsed < 75) {
        // Sub 75ms cerem 2 pași consecutivi (prinde botul instant, ignoră tremorul izolat)
        if (fastTurnStreak === 0) fastCandidate = elapsed;
        fastTurnStreak++;
        if (fastTurnStreak >= 2) {
          reactionLatency = fastCandidate;
          break;
        }
      } else {
        // Peste 75ms un viraj clar spre noua țintă confirmă reacția umană
        reactionLatency = elapsed;
        break;
      }
    } else {
      fastTurnStreak = 0;
    }
  }

  if (reactionLatency === null) {
    return { score: 25, passed: false, raw: "no reaction detected" };
  }

  // 4. Verificăm overshoot-ul (inerția spre vechea poziție în primele 140ms)
  const earlySamples = postPoints.filter(s => s.t - t0 <= 140);
  let hasOvershoot = false;
  if (earlySamples.length >= 2) {
    const dStart = Math.hypot(earlySamples[0].x - shiftedNode.oldX, earlySamples[0].y - shiftedNode.oldY);
    const dEnd = Math.hypot(earlySamples[earlySamples.length - 1].x - shiftedNode.oldX, earlySamples[earlySamples.length - 1].y - shiftedNode.oldY);
    hasOvershoot = dEnd < dStart || earlySamples.some(s => Math.hypot(s.x - shiftedNode.oldX, s.y - shiftedNode.oldY) < 28);
  }

  let score = 0;
  if (reactionLatency < 55 && !hasOvershoot) {
    score = 12; // Bot care citește coordonatele noi instantaneu fără inerție
  } else if (reactionLatency < 55 && hasOvershoot) {
    score = 22; // Pivot suspect sub 55ms
  } else if (reactionLatency >= 55 && reactionLatency <= 700) {
    score = hasOvershoot ? 95 : 82;
  } else if (reactionLatency > 700 && reactionLatency <= 1050) {
    score = 72;
  } else {
    score = 45;
  }

  return {
    score,
    passed: score >= 60,
    raw: `${Math.round(reactionLatency)}ms | overshoot:${hasOvershoot ? "da" : "nu"}`
  };
}

function evaluateInvarianceAndPolling(kin1, kin2) {
  const dts = [...kin1, ...kin2].map(s => s.dt).filter(dt => dt > 1 && dt < 80);
  const dtIqr = dts.length >= 4 ? quantile(dts, 0.75) - quantile(dts, 0.25) : 0;

  // Allow 60Hz VSync trackpads (dtIQR ~0.4-1.2ms) while still blocking exact fixed-timer bots (dtIQR < 0.25ms)
  const pollingScore = dtIqr < 0.25 ? 15 : (dtIqr < 1.0 ? 64 : clamp(Math.round(66 + dtIqr * 5.5), 66, 96));

  const v1 = mean(kin1.map(s => s.v));
  const v2 = mean(kin2.map(s => s.v));
  const speedRatio = Math.min(v1, v2) / Math.max(v1, v2, 0.001);

  let consistencyScore = 85;
  if (speedRatio > 0.995) {
    consistencyScore = 25;
  } else if (speedRatio >= 0.55) {
    consistencyScore = 90;
  } else {
    consistencyScore = 70;
  }

  const score = Math.round(pollingScore * 0.55 + consistencyScore * 0.45);
  return {
    score,
    passed: score >= 60,
    raw: `dtIQR:${dtIqr.toFixed(1)}ms | sim:${Math.round(speedRatio * 100)}%`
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