// Interactive canvas arena baseline (temporary placeholder until P2 merges their version).
// Supports variable 4-6 node constellations, interior-node perturbation, PointerEvent
// coalesced sampling, synthetic bot playback, and X-Ray / 2/3 power-law rendering.

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function initArena(canvas, initialChallenge, callbacks = {}) {
  const ctx = canvas.getContext('2d');
  const state = {
    challenge: initialChallenge,
    width: 680,
    height: 390,
    dpr: Math.min(window.devicePixelRatio || 1, 2),
    step: 1,
    drawing: false,
    playingBot: false,
    botAnimId: null,
    nodes: [],
    currentStroke: [],
    visitedOrder: [],
    pass1: null,
    pass1Order: null,
    pass2: null,
    perturbationEvent: { triggered: false },
    ripples: []
  };

  const getHitRadius = () => clamp(Math.min(state.width, state.height) * 0.088, 26, 38);

  function buildNodesFromChallenge() {
    const ch = state.challenge;
    if (!ch || !ch.nodes) return [];
    return ch.nodes.map((n) => ({
      ...n,
      baseX: n.rx * state.width,
      baseY: n.ry * state.height,
      x: n.rx * state.width,
      y: n.ry * state.height,
      hit: false,
      shifted: false
    }));
  }

  function resize() {
    const rect = canvas.parentElement.getBoundingClientRect();
    state.width = Math.max(280, Math.floor(rect.width));
    state.height = Math.max(320, Math.floor(rect.height));
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = state.width * state.dpr;
    canvas.height = state.height * state.dpr;
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    state.nodes = buildNodesFromChallenge();
  }

  function resetPassNodes() {
    state.nodes.forEach((n) => {
      n.x = n.baseX;
      n.y = n.baseY;
      n.hit = false;
      n.shifted = false;
    });
  }

  function resetArena() {
    if (state.botAnimId) cancelAnimationFrame(state.botAnimId);
    state.step = 1;
    state.drawing = false;
    state.playingBot = false;
    state.currentStroke = [];
    state.visitedOrder = [];
    state.pass1 = null;
    state.pass1Order = null;
    state.pass2 = null;
    state.perturbationEvent = { triggered: false };
    state.ripples = [];
    state.nodes = buildNodesFromChallenge();
    callbacks.onStateChange?.({ step: 1, visitedCount: 0, totalNodes: state.nodes.length });
  }

  function setChallenge(newChallenge) {
    state.challenge = newChallenge;
    resetArena();
  }

  function triggerInteriorPerturbation(targetNode, px, py, t, visitStep) {
    const cfg = state.challenge.perturbationConfig || {};
    const diag = Math.hypot(state.width, state.height);

    // Derive approach heading from the last few samples so the jump is truly perpendicular to hand momentum.
    let dx = targetNode.x - px;
    let dy = targetNode.y - py;
    if (state.currentStroke.length >= 4) {
      const ref = state.currentStroke[state.currentStroke.length - 4];
      const mvx = px - ref.x;
      const mvy = py - ref.y;
      if (Math.hypot(mvx, mvy) > 6) {
        dx = mvx;
        dy = mvy;
      }
    }
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;

    const sign = cfg.directionSign || 1;
    let perpX = -uy * sign;
    let perpY = ux * sign;
    const shiftMag = clamp((cfg.shiftRatio || 0.068) * diag, 26, 44);
    const margin = 44;

    let newX = targetNode.x + perpX * shiftMag;
    let newY = targetNode.y + perpY * shiftMag;

    if (newX < margin || newX > state.width - margin || newY < margin || newY > state.height - margin) {
      perpX = -perpX;
      perpY = -perpY;
      newX = clamp(targetNode.x + perpX * shiftMag, margin, state.width - margin);
      newY = clamp(targetNode.y + perpY * shiftMag, margin, state.height - margin);
    }

    state.perturbationEvent = {
      triggered: true,
      time: t,
      nodeId: targetNode.id,
      visitStep,
      oldX: targetNode.x,
      oldY: targetNode.y,
      newX,
      newY,
      shiftPx: Math.hypot(newX - targetNode.x, newY - targetNode.y),
      triggerPointerX: px,
      triggerPointerY: py,
      approachUx: ux,
      approachUy: uy,
      perpX,
      perpY
    };

    targetNode.x = newX;
    targetNode.y = newY;
    targetNode.shifted = true;
    state.ripples.push({ x: state.perturbationEvent.oldX, y: state.perturbationEvent.oldY, r: 10, alpha: 0.85, color: '#e68619' });
    state.ripples.push({ x: newX, y: newY, r: 8, alpha: 0.95, color: '#e34850' });
    callbacks.onPerturbation?.(state.perturbationEvent);
  }

  function recordPoint(x, y, t, pressure, pointerType) {
    if (!state.drawing) return;
    state.currentStroke.push({
      x,
      y,
      t,
      pressure: typeof pressure === 'number' ? pressure : 0.5,
      pointerType: pointerType || 'mouse'
    });

    const hitRadius = getHitRadius();
    const total = state.nodes.length;
    const cfg = state.challenge.perturbationConfig || {};
    const targetVisitStep = clamp(cfg.targetVisitStep ?? 2, 1, Math.max(1, total - 2));

    // Shift an interior node during pass 2 once the user approaches it.
    if (state.step === 2 && !state.perturbationEvent.triggered && state.visitedOrder.length === targetVisitStep) {
      const diag = Math.hypot(state.width, state.height);
      const triggerR = clamp((cfg.triggerRadiusRatio || 0.2) * diag, 65, 165);
      let candidate = null;
      let bestD = Infinity;
      for (const n of state.nodes) {
        if (n.hit) continue;
        const d = Math.hypot(n.x - x, n.y - y);
        if (d < triggerR && d > hitRadius + 14 && d < bestD) {
          bestD = d;
          candidate = n;
        }
      }
      if (candidate) {
        triggerInteriorPerturbation(candidate, x, y, t, targetVisitStep);
      }
    }

    for (const node of state.nodes) {
      if (!node.hit && Math.hypot(node.x - x, node.y - y) <= hitRadius) {
        node.hit = true;
        state.visitedOrder.push(node.id);
        state.ripples.push({
          x: node.x,
          y: node.y,
          r: 10,
          alpha: 0.9,
          color: state.step === 1 ? '#378ef0' : '#2d9d78'
        });

        callbacks.onStateChange?.({
          step: state.step,
          visitedCount: state.visitedOrder.length,
          totalNodes: total
        });

        if (state.visitedOrder.length === total) {
          finishStep();
          break;
        }
      }
    }
  }

  function finishStep() {
    state.drawing = false;
    if (state.step === 1) {
      state.pass1 = [...state.currentStroke];
      state.pass1Order = [...state.visitedOrder];
      state.step = 2;
      state.currentStroke = [];
      state.visitedOrder = [];
      resetPassNodes();
      callbacks.onStateChange?.({ step: 2, visitedCount: 0, totalNodes: state.nodes.length });
    } else if (state.step === 2) {
      state.pass2 = [...state.currentStroke];
      state.step = 3;
      callbacks.onStateChange?.({ step: 3, visitedCount: state.nodes.length, totalNodes: state.nodes.length });
      const pe = state.perturbationEvent;
      callbacks.onComplete?.({
        sessionHash: state.challenge.challengeId || `sess_${Date.now()}`,
        challengeId: state.challenge.challengeId,
        challengeToken: state.challenge.challengeToken,
        source: 'human',
        botLevel: null,
        viewport: { width: state.width, height: state.height },
        nodes: state.nodes.map(({ id, label, rx, ry, baseX, baseY }) => ({ id, label, x: baseX, y: baseY, baseX, baseY, rx, ry })),
        shiftedNode: pe?.triggered
          ? { id: pe.nodeId, oldX: pe.oldX, oldY: pe.oldY, newX: pe.newX, newY: pe.newY, perturbationTime: pe.time }
          : null,
        pass1: state.pass1,
        pass2: state.pass2,
        visitedOrder: state.pass1Order || state.nodes.map((n) => n.id)
      });
    }
  }

  function getPos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (state.playingBot || state.step === 3) return;
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    state.drawing = true;
    state.currentStroke = [];
    state.visitedOrder = [];
    resetPassNodes();
    if (state.step === 2) state.perturbationEvent = { triggered: false };
    const pos = getPos(e);
    recordPoint(pos.x, pos.y, performance.now(), e.pressure, e.pointerType);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!state.drawing || state.playingBot) return;
    // Prefer coalesced events for high-frequency hardware sensors, falling back to the base event.
    const raw = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const list = raw && raw.length > 0 ? raw : [e];
    for (const ev of list) {
      const pos = getPos(ev);
      recordPoint(pos.x, pos.y, ev.timeStamp || performance.now(), ev.pressure, ev.pointerType);
      if (!state.drawing) break;
    }
  });

  const onStrokeEnd = () => {
    if (!state.drawing || state.playingBot) return;
    state.drawing = false;
    if (state.visitedOrder.length < state.nodes.length) {
      state.currentStroke = [];
      state.visitedOrder = [];
      resetPassNodes();
      if (state.step === 2) state.perturbationEvent = { triggered: false };
      callbacks.onInterrupted?.();
    }
  };
  canvas.addEventListener('pointerup', onStrokeEnd);
  canvas.addEventListener('pointercancel', onStrokeEnd);

  // Replays a synthetic bot session directly on the canvas so judges can watch the attack live.
  function playSyntheticStroke(botSession, onFinished) {
    resetArena();
    state.playingBot = true;
    const hitR = getHitRadius();
    const pass1Pts = Array.isArray(botSession.pass1) ? botSession.pass1 : [];
    const pass2Pts = Array.isArray(botSession.pass2) ? botSession.pass2 : [];
    const shifted = botSession.shiftedNode || null;

    const animatePass = (pts, passNum, shiftedNode, doneCb) => {
      state.step = passNum;
      state.currentStroke = [];
      state.visitedOrder = [];
      resetPassNodes();
      callbacks.onStateChange?.({ step: passNum, visitedCount: 0, totalNodes: state.nodes.length, isBot: true });

      let idx = 0;
      let pertShown = false;

      const stepFrame = () => {
        if (!state.playingBot) return;
        for (let k = 0; k < 2 && idx < pts.length; k++, idx++) {
          const pt = pts[idx];
          state.currentStroke.push(pt);

          if (passNum === 2 && shiftedNode && !pertShown && pt.t >= shiftedNode.perturbationTime) {
            pertShown = true;
            state.perturbationEvent = {
              triggered: true,
              time: shiftedNode.perturbationTime,
              nodeId: shiftedNode.id,
              oldX: shiftedNode.oldX,
              oldY: shiftedNode.oldY,
              newX: shiftedNode.newX,
              newY: shiftedNode.newY
            };
            const targetNode = state.nodes.find((n) => n.id === shiftedNode.id);
            if (targetNode) {
              targetNode.x = shiftedNode.newX;
              targetNode.y = shiftedNode.newY;
              targetNode.shifted = true;
              state.ripples.push({ x: shiftedNode.oldX, y: shiftedNode.oldY, r: 10, alpha: 0.85, color: '#e68619' });
              state.ripples.push({ x: shiftedNode.newX, y: shiftedNode.newY, r: 8, alpha: 0.95, color: '#e34850' });
            }
            callbacks.onPerturbation?.(state.perturbationEvent);
          }

          for (const n of state.nodes) {
            if (!n.hit && Math.hypot(n.x - pt.x, n.y - pt.y) <= hitR) {
              n.hit = true;
              state.visitedOrder.push(n.id);
              state.ripples.push({ x: n.x, y: n.y, r: 10, alpha: 0.85, color: '#e34850' });
              callbacks.onStateChange?.({ step: passNum, visitedCount: state.visitedOrder.length, totalNodes: state.nodes.length, isBot: true });
            }
          }
        }

        if (idx < pts.length) {
          state.botAnimId = requestAnimationFrame(stepFrame);
        } else {
          if (passNum === 1) state.pass1 = pts;
          else state.pass2 = pts;
          doneCb();
        }
      };

      state.botAnimId = requestAnimationFrame(stepFrame);
    };

    animatePass(pass1Pts, 1, null, () => {
      setTimeout(() => {
        if (!state.playingBot) return;
        animatePass(pass2Pts, 2, shifted, () => {
          state.playingBot = false;
          state.step = 3;
          callbacks.onStateChange?.({ step: 3, visitedCount: state.nodes.length, totalNodes: state.nodes.length, isBot: true });
          onFinished?.(botSession);
        });
      }, 320);
    });
  }

  function drawLine(points, color, width, alpha = 1) {
    if (!points || points.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const w = state.width;
    const h = state.height;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
    for (let gx = 24; gx < w; gx += 28) {
      for (let gy = 24; gy < h; gy += 28) {
        ctx.fillRect(gx, gy, 1.2, 1.2);
      }
    }

    if (state.pass1) {
      drawLine(state.pass1, '#378ef0', 2.4, state.step === 2 ? 0.25 : 0.45);
    }

    if (state.pass2 && state.step === 3) {
      drawLine(state.pass2, state.playingBot ? '#e34850' : '#2d9d78', 3.0, 0.9);
    }

    if (state.currentStroke.length > 1) {
      const col = state.playingBot ? '#e34850' : (state.step === 1 ? '#378ef0' : '#2d9d78');
      drawLine(state.currentStroke, col, 3.2, 0.95);
    }

    if (state.perturbationEvent?.triggered) {
      const p = state.perturbationEvent;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(230, 134, 25, 0.75)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(p.oldX, p.oldY, 14, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(p.oldX, p.oldY);
      ctx.lineTo(p.newX, p.newY);
      ctx.stroke();
      ctx.restore();
    }

    for (let i = state.ripples.length - 1; i >= 0; i--) {
      const rp = state.ripples[i];
      rp.r += 2.0;
      rp.alpha -= 0.04;
      if (rp.alpha <= 0) {
        state.ripples.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.strokeStyle = rp.color;
      ctx.globalAlpha = rp.alpha;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const hitR = getHitRadius();
    state.nodes.forEach((n) => {
      const col = n.shifted ? '#e68619' : (n.hit ? '#2d9d78' : '#378ef0');
      ctx.save();
      ctx.strokeStyle = n.hit ? 'rgba(45, 157, 120, 0.25)' : 'rgba(55, 142, 240, 0.16)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(n.x, n.y, hitR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = n.hit ? col : '#1d1d1d';
      ctx.strokeStyle = col;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.arc(n.x, n.y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = n.hit ? '#ffffff' : col;
      ctx.beginPath();
      ctx.arc(n.x, n.y, 4, 0, Math.PI * 2);
      ctx.fill();

      ctx.font = '600 11px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(235, 235, 235, 0.78)';
      ctx.textAlign = 'center';
      ctx.fillText(n.label, n.x, n.y + 28);
      ctx.restore();
    });

    requestAnimationFrame(render);
  }

  window.addEventListener('resize', resize);
  resize();
  requestAnimationFrame(render);

  return {
    setChallenge,
    resetArena,
    getNodes: () => state.nodes.map(({ id, label, rx, ry, baseX, baseY, x, y }) => ({ id, label, rx, ry, baseX, baseY, x, y })),
    getViewport: () => ({ width: state.width, height: state.height }),
    playSyntheticStroke
  };
}

// Draws pass 1, pass 2, the geometric AI shadow, and the perturbation callout on the X-Ray canvas.
export function renderXRay(canvas, session, analysis, vizMode = 'velocity') {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width || 560));
  const h = Math.max(240, Math.floor(rect.height || 300));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!session || !session.pass1) {
    ctx.fillStyle = '#909090';
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Finalizează o verificare sau rulează un Bot AI pentru vizualizarea X-Ray.', w / 2, h / 2);
    return;
  }

  const sx = w / (session.viewport?.width || w);
  const sy = h / (session.viewport?.height || h);
  const p1Pts = Array.isArray(session.pass1) ? session.pass1 : [];
  const p2Pts = Array.isArray(session.pass2) ? session.pass2 : [];

  // Straight-line geometric AI reference path.
  const order = session.visitedOrder || session.nodes.map((n) => n.id);
  const nodeMap = new Map(session.nodes.map((n) => [n.id, n]));
  ctx.save();
  ctx.setLineDash([6, 6]);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  order.forEach((id, idx) => {
    const n = nodeMap.get(id);
    if (!n) return;
    const nx = (n.baseX ?? n.x) * sx;
    const ny = (n.baseY ?? n.y) * sy;
    if (idx === 0) ctx.moveTo(nx, ny);
    else ctx.lineTo(nx, ny);
  });
  ctx.stroke();
  ctx.restore();

  const drawScaled = (pts, mode, fallbackCol) => {
    if (!pts || pts.length < 2) return;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const dt = Math.max(1, b.t - a.t);
      const speed = (Math.hypot(b.x - a.x, b.y - a.y) / dt) * 1000;
      let col = fallbackCol;
      let lw = 2.6;
      if (mode === 'velocity') {
        const t = clamp(speed / 950, 0, 1);
        col = `hsl(${210 - t * 185}, 88%, 58%)`;
        lw = 2.8;
      } else if (mode === 'pressure') {
        const p = clamp(b.pressure ?? 0.5, 0, 1);
        col = `hsl(${215 + p * 120}, 85%, 60%)`;
        lw = 1.8 + p * 4.5;
      }
      ctx.strokeStyle = col;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(a.x * sx, a.y * sy);
      ctx.lineTo(b.x * sx, b.y * sy);
      ctx.stroke();
    }
  };

  drawScaled(p1Pts, vizMode === 'overlay' ? 'solid' : vizMode, 'rgba(55, 142, 240, 0.72)');
  drawScaled(p2Pts, vizMode === 'overlay' ? 'solid' : vizMode, analysis?.isHuman ? '#2d9d78' : '#e34850');

  session.nodes.forEach((n) => {
    ctx.fillStyle = '#2c2c2c';
    ctx.strokeStyle = '#6e6e6e';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc((n.baseX ?? n.x) * sx, (n.baseY ?? n.y) * sy, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  });

  const p = session.shiftedNode;
  if (p) {
    ctx.save();
    ctx.strokeStyle = '#e68619';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(p.oldX * sx, p.oldY * sy);
    ctx.lineTo(p.newX * sx, p.newY * sy);
    ctx.stroke();
    ctx.fillStyle = '#e68619';
    ctx.beginPath();
    ctx.arc(p.newX * sx, p.newY * sy, 6, 0, Math.PI * 2);
    ctx.fill();

    const reflexRaw = analysis?.metrics?.perturbationReflex?.raw;
    if (reflexRaw) {
      const label = `Salt nod interior: ${reflexRaw}`;
      ctx.font = '600 11px ui-monospace, monospace';
      const tw = ctx.measureText(label).width + 14;
      const bx = clamp(p.newX * sx - tw / 2, 8, w - tw - 8);
      const by = clamp(p.newY * sy - 28, 8, h - 28);
      ctx.fillStyle = 'rgba(29, 29, 29, 0.92)';
      ctx.strokeStyle = '#e68619';
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, tw, 20);
      ctx.strokeRect(bx, by, tw, 20);
      ctx.fillStyle = '#f5f5f5';
      ctx.fillText(label, bx + 7, by + 14);
    }
    ctx.restore();
  }
}

// Plots ln(v) against ln(curvature) alongside the ideal -1/3 human reference slope.
export function renderPowerLawChart(canvas, session, analysis) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(260, Math.floor(rect.width || 420));
  const h = Math.max(180, Math.floor(rect.height || 200));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const p1 = Array.isArray(session?.pass1) ? session.pass1 : [];
  const p2 = Array.isArray(session?.pass2) ? session.pass2 : [];
  const pts = [];

  [p1, p2].forEach((arr) => {
    for (let i = 2; i < arr.length - 2; i++) {
      const a = arr[i - 2];
      const b = arr[i];
      const c = arr[i + 2];
      const dt = Math.max(0.5, arr[i].t - arr[i - 1].t);
      const v = (Math.hypot(arr[i].x - arr[i - 1].x, arr[i].y - arr[i - 1].y) / dt) * 1000;
      const ab = Math.hypot(b.x - a.x, b.y - a.y);
      const bc = Math.hypot(c.x - b.x, c.y - b.y);
      const ac = Math.hypot(c.x - a.x, c.y - a.y);
      const area2 = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
      const kappa = (ab * bc * ac) > 1e-4 ? (2 * area2) / (ab * bc * ac) : 0;
      if (v > 20 && kappa >= 0.0008 && kappa <= 0.3) {
        pts.push({ lnK: Math.log(kappa), lnV: Math.log(v) });
      }
    }
  });

  if (pts.length < 4) {
    ctx.fillStyle = '#909090';
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Graficul Log-Log (Legea 2/3) apare după finalizarea sesiunii.', w / 2, h / 2);
    return;
  }

  const xs = pts.map((p) => p.lnK);
  const ys = pts.map((p) => p.lnV);
  const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
  const my = ys.reduce((s, v) => s + v, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const slope = den > 1e-9 ? num / den : 0;
  const intercept = my - slope * mx;
  const beta = -slope;

  const pad = { l: 40, r: 16, t: 18, b: 28 };
  const minX = Math.min(...xs) - 0.3;
  const maxX = Math.max(...xs) + 0.3;
  const minY = Math.min(...ys) - 0.3;
  const maxY = Math.max(...ys) + 0.3;
  const mapX = (x) => pad.l + ((x - minX) / (maxX - minX || 1)) * (w - pad.l - pad.r);
  const mapY = (y) => h - pad.b - ((y - minY) / (maxY - minY || 1)) * (h - pad.t - pad.b);

  ctx.strokeStyle = '#464646';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.l, pad.t);
  ctx.lineTo(pad.l, h - pad.b);
  ctx.lineTo(w - pad.r, h - pad.b);
  ctx.stroke();

  ctx.fillStyle = 'rgba(55, 142, 240, 0.72)';
  pts.forEach((p) => {
    ctx.beginPath();
    ctx.arc(mapX(p.lnK), mapY(p.lnV), 2.5, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.strokeStyle = analysis?.isHuman ? '#2d9d78' : '#e34850';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(mapX(minX), mapY(intercept + slope * minX));
  ctx.lineTo(mapX(maxX), mapY(intercept + slope * maxX));
  ctx.stroke();

  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(230, 134, 25, 0.8)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(mapX(minX), mapY(my - 0.333 * (minX - mx)));
  ctx.lineTo(mapX(maxX), mapY(my - 0.333 * (maxX - mx)));
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = '#b3b3b3';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText('ln(v)', 6, pad.t + 8);
  ctx.fillText('ln(κ) — curbură', w - 108, h - 8);
  ctx.fillStyle = '#e68619';
  const p1Raw = analysis?.metrics?.twoThirdsLaw?.raw || '';
  ctx.fillText(`Țintă β=0.33 | β=${beta.toFixed(2)} (${p1Raw})`, pad.l + 6, 13);
}
