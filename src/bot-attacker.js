// Adversarial AI bot generator compatible with P2's canvas-arena.js (playSyntheticStroke)
// and P1's biometrics-engine.js (analyzeSession).
//
// Levels:
//  1 (Deterministic): straight segments, constant velocity, fixed 16.67ms clock, instant redirect
//  2 (Stochastic): bell-curve speed + uniform white noise + 200ms artificial freeze on shift
//  3 (Adversarial): asymmetric arcs with 2/3 power-law slowdown + ~195ms inertial overshoot

export function generateBotPass(level, nodes, passNum, pertPreview = null, tStart = 1000) {
  const lvl = Number(level) || 1;
  const points = [];
  let t = tStart;

  if (!nodes || nodes.length < 2) return points;
  points.push({ x: nodes[0].x, y: nodes[0].y, t, pressure: 0.5, pointerType: 'mouse' });

  for (let seg = 0; seg < nodes.length - 1; seg++) {
    const isLastSeg = seg === nodes.length - 2;
    const pA = nodes[seg];
    const pB = nodes[seg + 1];
    const segLen = Math.hypot(pB.x - pA.x, pB.y - pA.y) || 1;
    const ux = (pB.x - pA.x) / segLen;
    const uy = (pB.y - pA.y) / segLen;
    const nx = -uy;
    const ny = ux;

    const steps = lvl === 1 ? 22 : (lvl === 2 ? 26 : 30);
    const arcAmp = (seg % 2 === 0 ? 1 : -1) * segLen * (0.09 + (passNum === 2 ? 0.012 : 0));
    let reacted = false;

    for (let i = 1; i <= steps; i++) {
      const u = i / steps;

      // In pass 2, react as soon as the cursor enters the perturbation trigger radius on the last node.
      if (passNum === 2 && isLastSeg && pertPreview && !reacted) {
        const probeX = pA.x + (pB.x - pA.x) * u;
        const probeY = pA.y + (pB.y - pA.y) * u;
        if (Math.hypot(pB.x - probeX, pB.y - probeY) < pertPreview.triggerRadius - 2) {
          reacted = true;
          // Push the exact trigger point so P2's arena fires the perturbation here.
          t += 16.67;
          const trigPt = { x: probeX, y: probeY, t, pressure: 0.5, pointerType: 'mouse' };
          points.push(trigPt);

          const target = pertPreview.to;

          if (lvl === 1) {
            // Instant DOM-aware redirect: immediate sharp lateral snap toward the new node coords.
            const midX = trigPt.x + (target.x - pB.x) * 0.85 + (target.x - trigPt.x) * 0.25;
            const midY = trigPt.y + (target.y - pB.y) * 0.85 + (target.y - trigPt.y) * 0.25;
            for (let k = 1; k <= 4; k++) {
              const w = k / 4;
              t += k === 1 ? 3.5 : 16.67;
              points.push({
                x: trigPt.x + (midX - trigPt.x) * w,
                y: trigPt.y + (midY - trigPt.y) * w,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
            for (let k = 1; k <= 8; k++) {
              const w = k / 8;
              t += 16.67;
              points.push({
                x: midX + (target.x - midX) * w,
                y: midY + (target.y - midY) * w,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
          } else if (lvl === 2) {
            // Freeze in place for ~200ms (artificial sleep), then snap with pixel jitter.
            for (let f = 0; f < 12; f++) {
              t += 16.67;
              points.push({ x: trigPt.x, y: trigPt.y, t, pressure: 0.5, pointerType: 'mouse' });
            }
            const sub = 12;
            for (let k = 1; k <= sub; k++) {
              const w = k / sub;
              t += 16.67;
              const jx = k < sub ? (Math.random() - 0.5) * 9 : 0;
              const jy = k < sub ? (Math.random() - 0.5) * 9 : 0;
              points.push({
                x: trigPt.x + (target.x - trigPt.x) * w + jx,
                y: trigPt.y + (target.y - trigPt.y) * w + jy,
                t,
                pressure: Number((0.25 + Math.random() * 0.6).toFixed(3)),
                pointerType: 'mouse'
              });
            }
          } else {
            // Adversarial level 3: drift ~195ms along the old heading (overshoot), then curve cleanly to target.
            const overDist = Math.min(segLen * 0.2, (pertPreview.magnitude || 32) * 0.7);
            const driftEnd = { x: trigPt.x + ux * overDist, y: trigPt.y + uy * overDist };
            for (let k = 1; k <= 12; k++) {
              const w = k / 12;
              const easeOut = 1 - (1 - w) ** 2;
              t += 13.5 + Math.random() * 5.5;
              points.push({
                x: trigPt.x + (driftEnd.x - trigPt.x) * easeOut + (Math.random() - 0.5) * 0.7,
                y: trigPt.y + (driftEnd.y - trigPt.y) * easeOut + (Math.random() - 0.5) * 0.7,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
            const rec = 14;
            for (let k = 1; k <= rec; k++) {
              const w = k / rec;
              const s = w * w * (3 - 2 * w);
              t += 12 + (1 - Math.sin(w * Math.PI)) * 10 + Math.random() * 4.5;
              points.push({
                x: driftEnd.x + (target.x - driftEnd.x) * s,
                y: driftEnd.y + (target.y - driftEnd.y) * s,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
          }

          // Trailing dwell samples so P2's 250ms post-node capture finishes smoothly.
          for (let d = 1; d <= 5; d++) {
            t += lvl === 3 ? (16 + Math.random() * 8) : 16.67;
            points.push({
              x: target.x + (lvl === 3 ? (Math.random() - 0.5) * 1.2 : 0),
              y: target.y + (lvl === 3 ? (Math.random() - 0.5) * 1.2 : 0),
              t,
              pressure: 0.5,
              pointerType: 'mouse'
            });
          }
          break;
        }
      }

      if (lvl === 1) {
        t += 16.67;
        points.push({
          x: pA.x + (pB.x - pA.x) * u,
          y: pA.y + (pB.y - pA.y) * u,
          t,
          pressure: 0.5,
          pointerType: 'mouse'
        });
      } else if (lvl === 2) {
        const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
        t += 16.67;
        const jx = i < steps ? (Math.random() - 0.5) * 9 : 0;
        const jy = i < steps ? (Math.random() - 0.5) * 9 : 0;
        points.push({
          x: pA.x + (pB.x - pA.x) * ease + jx,
          y: pA.y + (pB.y - pA.y) * ease + jy,
          t,
          pressure: Number((0.2 + Math.random() * 0.7).toFixed(3)),
          pointerType: 'mouse'
        });
      } else {
        const ease = u < 0.5 ? 2 * u * u : 1 - ((-2 * u + 2) ** 2) / 2;
        const asym = Math.sin(Math.PI * Math.pow(ease, 0.85));
        const bx = pA.x + (pB.x - pA.x) * ease + nx * arcAmp * asym;
        const by = pA.y + (pB.y - pA.y) * ease + ny * arcAmp * asym;
        const drift = Math.sin(u * Math.PI * 3 + seg * 1.7 + passNum) * 1.5;
        const slowdown = 1 + 0.85 * Math.pow(Math.cos(Math.PI * u), 2);
        t += 11.5 * slowdown + Math.random() * 4.8;
        points.push({
          x: bx + nx * drift,
          y: by + ny * drift,
          t,
          pressure: 0.5,
          pointerType: 'mouse'
        });
      }
    }
  }

  // Short trailing tail on pass 1 so P2's post-hit window completes cleanly.
  if (passNum === 1) {
    const last = nodes[nodes.length - 1];
    for (let d = 1; d <= 4; d++) {
      t += lvl === 3 ? (16 + Math.random() * 7) : 16.67;
      points.push({ x: last.x, y: last.y, t, pressure: 0.5, pointerType: 'mouse' });
    }
  }

  return points;
}
