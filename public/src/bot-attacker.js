// Adversarial AI bot generator compatible with P2's canvas-arena.js (playSyntheticStroke)
// and P1's biometrics-engine.js (analyzeSession).
// Perturbation triggers on an interior node (node index 2 = 3rd visited node).
//
// Levels:
//  1 (Deterministic): linear segments, constant speed, fixed 16.67ms clock, instant redirect
//  2 (Stochastic): bell-curve speed + uniform Math.random() white noise + 200ms sleep freeze
//  3 (Adversarial): distinct human-like Bézier arcs per pass, but fixed 16.67ms clock & superhuman reflex

export function generateBotPass(level, nodes, passNum, pertPreview = null, tStart = 1000) {
  const lvl = Number(level) || 1;
  const points = [];
  let t = tStart;

  if (!nodes || nodes.length < 2) return points;
  const pertNodeIdx = nodes.length >= 4 ? 2 : nodes.length - 1;

  // Pentru Nivel 3: mici abateri naturale (±6px) la fiecare pas ca Pas 1 și Pas 2 să nu se suprapună
  const passNodes = lvl === 3
    ? nodes.map((n, idx) => ({
        x: n.x + (idx === 0 || idx === nodes.length - 1 ? (Math.random() - 0.5) * 6 : (Math.random() - 0.5) * 12),
        y: n.y + (idx === 0 || idx === nodes.length - 1 ? (Math.random() - 0.5) * 6 : (Math.random() - 0.5) * 12)
      }))
    : nodes;

  points.push({ x: passNodes[0].x, y: passNodes[0].y, t, pressure: 0.5, pointerType: 'mouse' });

  for (let seg = 0; seg < passNodes.length - 1; seg++) {
    const isPertTargetSeg = passNum === 2 && (seg + 1) === pertNodeIdx && Boolean(pertPreview);
    const prevWasPerturbed = passNum === 2 && seg === pertNodeIdx && Boolean(pertPreview);

    const pA = prevWasPerturbed ? pertPreview.to : passNodes[seg];
    const pB = isPertTargetSeg ? nodes[seg + 1] : passNodes[seg + 1];
    const segLen = Math.hypot(pB.x - pA.x, pB.y - pA.y) || 1;
    const ux = (pB.x - pA.x) / segLen;
    const uy = (pB.y - pA.y) / segLen;
    const nx = -uy;
    const ny = ux;

    const steps = lvl === 1 ? 22 : (lvl === 2 ? 26 : 26 + Math.floor(Math.random() * 7));
    const arcDir = (seg % 2 === 0 ? 1 : -1);
    const arcAmp = lvl === 3
      ? arcDir * segLen * (0.06 + Math.random() * 0.11)
      : arcDir * segLen * 0.10;
    const phase = Math.random() * Math.PI * 2;
    let reacted = false;

    for (let i = 1; i <= steps; i++) {
      const u = i / steps;

      if (isPertTargetSeg && !reacted) {
        const probeX = pA.x + (pB.x - pA.x) * u;
        const probeY = pA.y + (pB.y - pA.y) * u;
        if (Math.hypot(pB.x - probeX, pB.y - probeY) < pertPreview.triggerRadius - 4) {
          reacted = true;
          const prevPt = points[points.length - 1];
          t += 16.67;

          let trigX = probeX;
          let trigY = probeY;
          if (lvl === 3) {
            const easeCur = 0.5 - 0.5 * Math.cos(Math.PI * u);
            const arcCur = Math.sin(Math.PI * easeCur) * arcAmp;
            trigX = pA.x + (pB.x - pA.x) * easeCur + nx * arcCur;
            trigY = pA.y + (pB.y - pA.y) * easeCur + ny * arcCur;
          }

          const trigPt = { x: trigX, y: trigY, t, pressure: 0.5, pointerType: 'mouse' };
          points.push(trigPt);

          const target = pertPreview.to;

          if (lvl === 1) {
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
          } else if (lvl === 3) {
            // Viraj Bézier lin (fără colț „V”), dar cu reacție supraumană (<40ms, fără overshoot) și ceas fix
            const tDx = trigPt.x - prevPt.x;
            const tDy = trigPt.y - prevPt.y;
            const tMag = Math.hypot(tDx, tDy) || 1;
            const tx = tDx / tMag;
            const ty = tDy / tMag;

            const ctrl = {
              x: trigPt.x + tx * 8 + (target.x - trigPt.x) * 0.4,
              y: trigPt.y + ty * 8 + (target.y - trigPt.y) * 0.4
            };
            for (let k = 1; k <= 14; k++) {
              const w = k / 14;
              const s = w * w * (3 - 2 * w);
              const omt = 1 - s;
              t += 16.67;
              points.push({
                x: omt * omt * trigPt.x + 2 * omt * s * ctrl.x + s * s * target.x,
                y: omt * omt * trigPt.y + 2 * omt * s * ctrl.y + s * s * target.y,
                t,
                pressure: 0.5,
                pointerType: 'mouse'
              });
            }
          } else {
            // Level 2: artificial sleep(200ms) freeze before snapping with uniform white noise.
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
        // Level 3: arc distinct per pas + viteză clopot, dar ceas sintetic 16.67ms
        const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
        const arc = Math.sin(Math.PI * ease) * arcAmp;
        const wave = Math.sin(u * Math.PI * 3 + phase) * 1.4;
        t += 16.67;
        points.push({
          x: pA.x + (pB.x - pA.x) * ease + nx * (arc + wave),
          y: pA.y + (pB.y - pA.y) * ease + ny * (arc + wave),
          t,
          pressure: 0.5,
          pointerType: 'mouse'
        });
      }
    }
  }

  // Brief trailing tail so the arena closes the stroke cleanly.
  const endNode = passNodes[passNodes.length - 1];
  for (let d = 1; d <= 3; d++) {
    t += 16.67;
    points.push({ x: endNode.x, y: endNode.y, t, pressure: 0.5, pointerType: 'mouse' });
  }

  return points;
}