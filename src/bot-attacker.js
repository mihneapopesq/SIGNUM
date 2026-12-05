// Adversarial AI bot generator for testing SIGNUM 2080.
// Supports variable node constellations (4-6 nodes) and interior node perturbation:
//  - Level 1 (Deterministic): linear segments, constant speed, fixed dt, instant DOM redirect
//  - Level 2 (Stochastic): bell-curve speed + uniform white noise + 200ms artificial sleep freeze
//  - Level 3 (Adversarial): asymmetric arcs following 2/3 power-law slowdown + simulated inertia

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function resolvePixelNodes(challenge, viewport) {
  return challenge.nodes.map((n) => ({
    ...n,
    baseX: n.rx * viewport.width,
    baseY: n.ry * viewport.height,
    x: n.rx * viewport.width,
    y: n.ry * viewport.height
  }));
}

function computeInteriorShift(prevNode, targetNode, perturbationConfig, viewport) {
  const diag = Math.hypot(viewport.width, viewport.height);
  const dx = targetNode.baseX - prevNode.baseX;
  const dy = targetNode.baseY - prevNode.baseY;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;

  const sign = perturbationConfig.directionSign || 1;
  let perpX = -uy * sign;
  let perpY = ux * sign;
  const shiftMag = clamp((perturbationConfig.shiftRatio || 0.068) * diag, 26, 44);
  const margin = 44;

  // Keep the displacement perpendicular to the approach direction so the turn angle is clean.
  let newX = targetNode.baseX + perpX * shiftMag;
  let newY = targetNode.baseY + perpY * shiftMag;

  if (newX < margin || newX > viewport.width - margin || newY < margin || newY > viewport.height - margin) {
    perpX = -perpX;
    perpY = -perpY;
    newX = clamp(targetNode.baseX + perpX * shiftMag, margin, viewport.width - margin);
    newY = clamp(targetNode.baseY + perpY * shiftMag, margin, viewport.height - margin);
  }

  return {
    oldX: targetNode.baseX,
    oldY: targetNode.baseY,
    newX,
    newY,
    shiftPx: Math.hypot(newX - targetNode.baseX, newY - targetNode.baseY),
    approachUx: ux,
    approachUy: uy,
    perpX,
    perpY
  };
}

function buildPassPoints(level, nodes, passNum, pertPlan, viewport, tStart) {
  const points = [];
  const visitedOrder = nodes.map((n) => n.id);
  let t = tStart;
  let perturbationEvent = { triggered: false };

  // Trigger close enough to the interior node that an instant redirect produces a sharp corner.
  const triggerDist = clamp(pertPlan.shift.shiftPx * 1.55, 52, 82);
  const targetStep = clamp(pertPlan.config.targetVisitStep ?? 2, 1, Math.max(1, nodes.length - 2));

  points.push({ x: nodes[0].baseX, y: nodes[0].baseY, t, pressure: 0.5, pointerType: 'mouse' });

  for (let seg = 0; seg < nodes.length - 1; seg++) {
    const isPerturbedTarget = passNum === 2 && (seg + 1) === targetStep;
    const prevWasPerturbed = passNum === 2 && seg === targetStep;

    const pA = prevWasPerturbed
      ? { x: pertPlan.shift.newX, y: pertPlan.shift.newY }
      : { x: nodes[seg].baseX, y: nodes[seg].baseY };
    const pBOrig = { x: nodes[seg + 1].baseX, y: nodes[seg + 1].baseY };

    const segLen = Math.hypot(pBOrig.x - pA.x, pBOrig.y - pA.y) || 1;
    const ux = (pBOrig.x - pA.x) / segLen;
    const uy = (pBOrig.y - pA.y) / segLen;
    const nx = -uy;
    const ny = ux;

    const steps = level === 1 ? 22 : (level === 2 ? 26 : 30);
    const l3Arc = (seg % 2 === 0 ? 1 : -1) * segLen * (0.08 + (passNum === 2 ? 0.014 : 0));
    let perturbedMidSeg = false;

    for (let i = 1; i <= steps; i++) {
      const u = i / steps;

      if (isPerturbedTarget && !perturbedMidSeg) {
        const curX = pA.x + (pBOrig.x - pA.x) * u;
        const curY = pA.y + (pBOrig.y - pA.y) * u;
        if (Math.hypot(pBOrig.x - curX, pBOrig.y - curY) <= triggerDist) {
          perturbedMidSeg = true;
          const trigPt = points[points.length - 1];
          perturbationEvent = {
            triggered: true,
            time: t,
            nodeId: nodes[seg + 1].id,
            visitStep: targetStep,
            ...pertPlan.shift,
            triggerPointerX: trigPt.x,
            triggerPointerY: trigPt.y
          };

          const targetNew = { x: pertPlan.shift.newX, y: pertPlan.shift.newY };

          if (level === 1) {
            // Instant pivot right after the DOM coordinate update, zero overshoot.
            const subSteps = 12;
            for (let k = 1; k <= subSteps; k++) {
              const w = k / subSteps;
              t += k === 1 ? 3.2 : 16.67;
              points.push({
                x: trigPt.x + (targetNew.x - trigPt.x) * w,
                y: trigPt.y + (targetNew.y - trigPt.y) * w,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
          } else if (level === 2) {
            // Naive sleep(200ms) freeze before snapping to the shifted node with random noise.
            for (let f = 0; f < 12; f++) {
              t += 16.67;
              points.push({ x: trigPt.x, y: trigPt.y, t, pressure: 0.5, pointerType: 'mouse' });
            }
            const subSteps = 12;
            for (let k = 1; k <= subSteps; k++) {
              const w = k / subSteps;
              t += 16.67;
              const jx = k < subSteps ? (Math.random() - 0.5) * 9.5 : 0;
              const jy = k < subSteps ? (Math.random() - 0.5) * 9.5 : 0;
              points.push({
                x: trigPt.x + (targetNew.x - trigPt.x) * w + jx,
                y: trigPt.y + (targetNew.y - trigPt.y) * w + jy,
                t,
                pressure: Number((0.25 + Math.random() * 0.6).toFixed(3)),
                pointerType: 'mouse'
              });
            }
          } else {
            // Informed bot: keeps drifting on the old heading for ~195ms before steering smoothly.
            const overshootDist = Math.min(segLen * 0.22, pertPlan.shift.shiftPx * 0.65);
            const inertiaEnd = {
              x: trigPt.x + pertPlan.shift.approachUx * overshootDist,
              y: trigPt.y + pertPlan.shift.approachUy * overshootDist
            };
            for (let k = 1; k <= 12; k++) {
              const w = k / 12;
              const easeOut = 1 - (1 - w) ** 2;
              t += 14 + Math.random() * 5.2;
              points.push({
                x: trigPt.x + (inertiaEnd.x - trigPt.x) * easeOut + (Math.random() - 0.5) * 0.8,
                y: trigPt.y + (inertiaEnd.y - trigPt.y) * easeOut + (Math.random() - 0.5) * 0.8,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
            const recSteps = 14;
            for (let k = 1; k <= recSteps; k++) {
              const w = k / recSteps;
              const s = w * w * (3 - 2 * w);
              const dt = 12 + (1 - Math.sin(w * Math.PI)) * 11 + Math.random() * 4;
              t += dt;
              const arc = Math.sin(w * Math.PI) * 10;
              points.push({
                x: inertiaEnd.x + (targetNew.x - inertiaEnd.x) * s + pertPlan.shift.approachUx * arc * 0.3,
                y: inertiaEnd.y + (targetNew.y - inertiaEnd.y) * s + pertPlan.shift.approachUy * arc * 0.3,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
          }
          break;
        }
      }

      if (level === 1) {
        t += 16.67;
        points.push({
          x: pA.x + (pBOrig.x - pA.x) * u,
          y: pA.y + (pBOrig.y - pA.y) * u,
          t,
          pressure: 0.5,
          pointerType: 'mouse'
        });
      } else if (level === 2) {
        const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
        t += 16.67;
        const jx = i < steps ? (Math.random() - 0.5) * 9.5 : 0;
        const jy = i < steps ? (Math.random() - 0.5) * 9.5 : 0;
        points.push({
          x: pA.x + (pBOrig.x - pA.x) * ease + jx,
          y: pA.y + (pBOrig.y - pA.y) * ease + jy,
          t,
          pressure: Number((0.2 + Math.random() * 0.7).toFixed(3)),
          pointerType: 'mouse'
        });
      } else {
        // Asymmetric wrist-like arc with slower steps near high-curvature turns.
        const ease = u < 0.5 ? 2 * u * u : 1 - ((-2 * u + 2) ** 2) / 2;
        const asym = Math.sin(Math.PI * Math.pow(ease, 0.85));
        const baseX = pA.x + (pBOrig.x - pA.x) * ease + nx * l3Arc * asym;
        const baseY = pA.y + (pBOrig.y - pA.y) * ease + ny * l3Arc * asym;

        const drift = Math.sin(u * Math.PI * 3 + seg * 1.7 + passNum) * 1.6;
        const turnSlowdown = 1 + 0.85 * Math.pow(Math.cos(Math.PI * u), 2);
        t += 11.5 * turnSlowdown + Math.random() * 4.8;

        points.push({
          x: baseX + nx * drift,
          y: baseY + ny * drift,
          t,
          pressure: 0.5,
          pointerType: 'mouse'
        });
      }
    }
  }

  return { points, visitedOrder, perturbationEvent, endTime: t };
}

// Generates a full synthetic session matching CONTRACT.md for P1's analyzeSession().
export function generateBotSession(level, challenge, viewport) {
  const numericLevel = Number(level) || 1;
  const nodes = resolvePixelNodes(challenge, viewport);
  const targetStep = clamp(challenge.perturbationConfig?.targetVisitStep ?? 2, 1, Math.max(1, nodes.length - 2));
  const shift = computeInteriorShift(nodes[targetStep - 1], nodes[targetStep], challenge.perturbationConfig || {}, viewport);
  const pertPlan = { config: challenge.perturbationConfig || {}, shift };

  const t0 = 1000;
  const res1 = buildPassPoints(numericLevel, nodes, 1, pertPlan, viewport, t0);
  const res2 = buildPassPoints(numericLevel, nodes, 2, pertPlan, viewport, res1.endTime + 380);
  const pe = res2.perturbationEvent;

  return {
    sessionHash: challenge.challengeId || `bot_${Date.now()}`,
    challengeId: challenge.challengeId,
    challengeToken: challenge.challengeToken,
    source: `bot_level_${numericLevel}`,
    botLevel: numericLevel,
    viewport,
    nodes: nodes.map((n) => ({
      id: n.id,
      label: n.label,
      x: n.baseX,
      y: n.baseY,
      baseX: n.baseX,
      baseY: n.baseY,
      rx: n.rx,
      ry: n.ry
    })),
    shiftedNode: pe?.triggered
      ? {
          id: pe.nodeId,
          oldX: pe.oldX,
          oldY: pe.oldY,
          newX: pe.newX,
          newY: pe.newY,
          perturbationTime: pe.time
        }
      : null,
    pass1: res1.points,
    pass2: res2.points,
    visitedOrder: res1.visitedOrder
  };
}
