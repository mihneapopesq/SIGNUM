/**
 * src/canvas-arena.js — Persoana 2 (Arena interactiva, senzori & X-Ray)
 *
 * Flux: IDLE -> PASS_1 -> IDLE -> PASS_2 (cu perturbatie) -> RESULT
 * Contract de date (P1/P3):
 *  - Punct: { x, y, t, pressure, pointerType }
 *  - x, y in pixeli CSS relativ la canvas; t si perturbationTime in ms
 *  - Nodurile din config (P3) sunt normalizate 0..1
 */

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;

/* ───────────── PRNG determinist (acelasi seed => aceeasi constelatie si perturbatie) ───────────── */

function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return (h ^= h >>> 16) >>> 0;
}

function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rngFromSeed(seed) {
  return mulberry32(xmur3(String(seed)));
}

/** Genereaza 4 noduri normalizate (0..1) cu distanta minima intre ele. */
export function generateNodes(seed) {
  const rng = rngFromSeed(seed + ':nodes');
  const M = 0.14;
  const MIN = 0.28;
  for (let attempt = 0; attempt < 300; attempt++) {
    const pts = [];
    for (let guard = 0; pts.length < 4 && guard < 100; guard++) {
      const p = { x: lerp(M, 1 - M, rng()), y: lerp(M, 1 - M, rng()) };
      if (pts.every((q) => Math.hypot(p.x - q.x, p.y - q.y) >= MIN)) pts.push(p);
    }
    if (pts.length === 4) return pts;
  }
  return [{ x: 0.2, y: 0.3 }, { x: 0.75, y: 0.2 }, { x: 0.8, y: 0.75 }, { x: 0.3, y: 0.8 }];
}

/* ───────────── Geometrie & procesare vizuala ───────────── */

// Distanta minima de la punctul c la segmentul [a, b] (evita ratarea nodurilor la miscari rapide)
function distSeg(a, b, c) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? clamp(((c.x - a.x) * dx + (c.y - a.y) * dy) / l2, 0, 1) : 0;
  return Math.hypot(a.x + t * dx - c.x, a.y + t * dy - c.y);
}

// Viteza netezita pe o fereastra de k puncte (pentru heatmap si graficul X-Ray)
function smoothSpeeds(pts, k = 3) {
  return pts.map((p, i) => {
    const q = pts[Math.max(0, i - k)];
    return Math.hypot(p.x - q.x, p.y - q.y) / Math.max(1, p.t - q.t);
  });
}

// Verifica daca dispozitivul trimite presiune reala (Wacom/stylus) sau constanta (mouse/touch)
function pressureVaries(pts) {
  let lo = 1;
  let hi = 0;
  for (const p of pts) {
    if (p.pressure < lo) lo = p.pressure;
    if (p.pressure > hi) hi = p.pressure;
  }
  return hi - lo > 0.02;
}

/* ───────────── Stare & ciclu de viata ───────────── */

let A = null;
const PALETTE = { bg: '#070a12', cyan: '#22d3ee', magenta: '#ff2d95', orange: '#ffa31a' };

export function initArena(canvas, config = {}, callbacks = {}) {
  destroyArena();
  // Blocheaza scroll-ul, zoom-ul si selectia de text pe mobil/tableta
  const s = canvas.style;
  s.touchAction = 'none';
  s.overscrollBehavior = 'none';
  s.userSelect = 'none';
  s.webkitUserSelect = 'none';
  s.webkitTouchCallout = 'none';

  A = {
    canvas,
    ctx: canvas.getContext('2d'),
    cb: callbacks,
    hud: config.hud !== false,
    xray: false,
    synth: false,
    synthUsed: false,
    raf: 0,
    finishTimer: 0,
  };
  bind();
  setup(config);

  // Recalculeaza coordonatele daca se redimensioneaza fereastra sau se roteste telefonul
  A.ro = new ResizeObserver(() => {
    const r = canvas.getBoundingClientRect();
    if (Math.abs(r.width - A.w) < 1 && Math.abs(r.height - A.h) < 1) return;
    const hadProgress = A.step > 1 || A.active;
    layout();
    resetSession();
    if (hadProgress) A.msg = 'Ecranul s-a redimensionat. Reia de la Pasul 1.';
  });
  A.ro.observe(canvas);
  loop();
}

export function destroyArena() {
  if (!A) return;
  cancelAnimationFrame(A.raf);
  clearTimeout(A.finishTimer);
  A.ro?.disconnect();
  for (const [type, fn] of Object.entries(A.on)) A.canvas.removeEventListener(type, fn);
  A = null;
}

/** Fara argument: reia cu aceleasi noduri. Cu config nou ({seed, nodes?}): constelatie noua. */
export function resetArena(config) {
  if (!A) return;
  if (config) setup(config);
  else resetSession();
}

function setup(config) {
  A.seed = String(config.seed ?? Date.now().toString(36));
  A.nodesNorm =
    Array.isArray(config.nodes) && config.nodes.length === 4
      ? config.nodes.map((n) => ({ x: n.x, y: n.y }))
      : generateNodes(A.seed);
  A.pc = { minPx: 34, maxPx: 46, trigMinPx: 85, trigMaxPx: 115, ...(config.perturbationConfig || {}) };
  layout();
  resetSession();
}

// Scaleaza nodurile si parametrii perturbatiei proportional cu dimensiunea canvas-ului
function layout() {
  const r = A.canvas.getBoundingClientRect();
  A.w = Math.max(1, r.width);
  A.h = Math.max(1, r.height);
  A.dpr = window.devicePixelRatio || 1;
  A.canvas.width = Math.round(A.w * A.dpr);
  A.canvas.height = Math.round(A.h * A.dpr);
  A.nodes = A.nodesNorm.map((n) => ({ x: n.x * A.w, y: n.y * A.h }));
  A.r = Math.max(16, Math.min(A.w, A.h) * 0.035);
  A.hit = A.r * 1.6;
  const scale = clamp(Math.min(A.w, A.h) / 700, 0.7, 1.3);
  const rng = rngFromSeed(A.seed + ':pert');
  A.plan = {
    angle: rng() * TAU,
    mag: lerp(A.pc.minPx, A.pc.maxPx, rng()) * scale,
    trig: lerp(A.pc.trigMinPx, A.pc.trigMaxPx, rng()) * scale,
  };
}

function resetSession() {
  clearTimeout(A.finishTimer);
  Object.assign(A, {
    step: 1,
    active: false,
    synthUsed: false, // FIX 2: reseteaza eticheta de bot la sesiune noua
    stats: { coalescedPoints: 0, plainPoints: 0 }, // Reseteaza contoarele de senzori per sesiune
    points: [],
    order: [],
    passes: { 1: [], 2: [] },
    orders: { 1: [], 2: [] },
    nodesCur: A.nodes.map((n) => ({ ...n })),
    fired: null,
    firedAtWall: 0,
    pertTime: null,
    reachedAt: null,
    finishTimer: 0,
    pointerId: null,
    telemetry: null,
    msg: 'Uneste cele 4 noduri dintr-o singura linie. Incepe de pe oricare.',
  });
  emitState();
}

export function getState() {
  if (!A) return 'IDLE';
  return A.step === 3 ? 'RESULT' : A.active ? `PASS_${A.step}` : 'IDLE';
}

function emitState() {
  A.cb.onStateChange?.({ state: getState(), step: A.step });
}

/* ───────────── API public pentru P3 (app.js & bot-attacker.js) ───────────── */

export function getNodes() {
  return {
    nodes: A.nodes.map((n) => ({ ...n })),
    nodesNorm: A.nodesNorm.map((n) => ({ ...n })),
    radius: A.r,
    hitRadius: A.hit,
    canvas: { width: A.w, height: A.h },
  };
}

/** Returneaza unde va sari nodul `i` si raza de declansare (folosit de simulatorul de bot). */
export function previewPerturbation(i, prevNode = null) {
  const from = A.nodes[i];
  const approach = prevNode ? { x: from.x - prevNode.x, y: from.y - prevNode.y } : null;
  return {
    from: { ...from },
    to: targetFor(from, approach),
    triggerRadius: A.plan.trig,
    magnitude: A.plan.mag,
    angle: A.plan.angle,
  };
}

export function setXRay(on) {
  if (A) A.xray = !!on;
}

export function exportSession(label) {
  return buildTelemetry(label);
}

export function downloadSession(label) {
  const data = JSON.stringify(buildTelemetry(label), null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = `arena-${label || 'sesiune'}-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * Reda un traseu sintetic (bot P3) prin acelasi pipeline ca un om:
 * puncte -> detectie noduri -> perturbatie -> telemetrie.
 */
export function playSyntheticStroke(points, { speed = 1 } = {}) {
  return new Promise((resolve) => {
    if (!A || A.active || A.step > 2 || !points?.length) return resolve(false);
    A.synth = true;
    A.synthUsed = true;
    if (!begin(points[0])) {
      A.synth = false;
      return resolve(false);
    }
    const t0 = points[0].t;
    const start = performance.now();
    let i = 1;
    const tick = () => {
      if (!A) return resolve(false);
      const elapsed = (performance.now() - start) * speed;
      while (A.active && i < points.length && points[i].t - t0 <= elapsed) move(points[i++]);
      if (A.active && i < points.length) return requestAnimationFrame(tick);
      if (A.active) finishStroke();
      A.synth = false;
      resolve(true);
    };
    requestAnimationFrame(tick);
  });
}

/* ───────────── Achizitie senzori hardware (PointerEvent) ───────────── */

function bind() {
  const c = A.canvas;
  const toPt = (ev, rect, fallbackPressure = 0.5) => {
    const rawP = typeof ev.pressure === 'number' && !Number.isNaN(ev.pressure) ? ev.pressure : fallbackPressure;
    return {
      x: ev.clientX - rect.left,
      y: ev.clientY - rect.top,
      t: ev.timeStamp,
      pressure: rawP > 0 ? rawP : fallbackPressure,
      pointerType: ev.pointerType,
    };
  };

  A.on = {
    pointerdown(ev) {
      if (!ev.isPrimary || A.synth) return;
      ev.preventDefault();
      const baseP = ev.pressure > 0 ? ev.pressure : 0.5;
      if (begin(toPt(ev, c.getBoundingClientRect(), baseP))) {
        A.pointerId = ev.pointerId;
        try {
          c.setPointerCapture(ev.pointerId);
        } catch {
          /* ignorat pentru evenimente sintetice */
        }
      }
    },
    pointermove(ev) {
      if (!A.active || A.synth || ev.pointerId !== A.pointerId) return;
      ev.preventDefault();
      const rect = c.getBoundingClientRect();
      // Citeste toate punctele brute ale senzorului dintre doua frame-uri (cu fallback)
      const co = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
      const list = co.length ? co : [ev];
      const parentP = ev.pressure > 0 ? ev.pressure : 0.5;
      if (co.length) A.stats.coalescedPoints += co.length;
      else A.stats.plainPoints += 1;
      for (const e of list) {
        if (!A.active) break;
        move(toPt(e, rect, parentP));
      }
    },
    pointerup(ev) {
      if (ev.pointerId === A.pointerId && A.active) finishStroke();
    },
    pointercancel(ev) {
      if (ev.pointerId === A.pointerId && A.active) finishStroke();
    },
    contextmenu(ev) {
      ev.preventDefault();
    },
  };
  for (const [type, fn] of Object.entries(A.on)) c.addEventListener(type, fn, { passive: false });
}

/* ───────────── State Machine & Motor de Perturbatie ───────────── */

function nodeAt(p) {
  let best = -1;
  let bd = A.hit;
  A.nodesCur.forEach((n, i) => {
    const d = Math.hypot(p.x - n.x, p.y - n.y);
    if (d <= bd) {
      bd = d;
      best = i;
    }
  });
  return best;
}

function begin(p) {
  if (A.active || A.step > 2) return false;
  const i = nodeAt(p);
  if (i < 0) {
    A.msg = 'Incepe de pe un nod luminos.';
    return false;
  }
  Object.assign(A, {
    active: true,
    points: [p],
    order: [i],
    fired: null,
    pertTime: null,
    reachedAt: null,
    nodesCur: A.nodes.map((n) => ({ ...n })),
    msg: A.step === 1 ? 'Pasul 1: continua prin celelalte noduri.' : 'Pasul 2: repeta traseul.',
  });
  emitState();
  A.cb.onPoint?.(p, { state: getState() });
  return true;
}

// Computes a snappy perpendicular shift for the perturbed interior node, staying inside canvas bounds.
function targetFor(from, approachVec = null) {
  const { angle, mag } = A.plan;
  const m = A.r * 1.8;
  let candidates = [angle, angle + Math.PI];

  // Prefer shifting perpendicular to the incoming cursor vector so the jump is unmistakable.
  if (approachVec && Math.hypot(approachVec.x, approachVec.y) > 4) {
    const baseAngle = Math.atan2(approachVec.y, approachVec.x);
    const sign = angle > Math.PI ? 1 : -1;
    candidates = [baseAngle + sign * (Math.PI / 2), baseAngle - sign * (Math.PI / 2)];
  }

  for (const a of candidates) {
    const to = { x: from.x + Math.cos(a) * mag, y: from.y + Math.sin(a) * mag };
    if (to.x >= m && to.x <= A.w - m && to.y >= m && to.y <= A.h - m) return to;
  }
  const dirX = from.x > A.w / 2 ? -1 : 1;
  const dirY = from.y > A.h / 2 ? -1 : 1;
  return {
    x: clamp(from.x + dirX * mag * 0.75, m, A.w - m),
    y: clamp(from.y + dirY * mag * 0.65, m, A.h - m),
  };
}

// Triggers instant interior-node perturbation and records exact timestamp.
function fire(k, p) {
  const from = { ...A.nodesCur[k] };
  const refIdx = Math.max(0, A.points.length - 5);
  const refPt = A.points[refIdx] || p;
  const to = targetFor(from, { x: p.x - refPt.x, y: p.y - refPt.y });
  A.nodesCur[k] = to;
  A.pertTime = p.t;
  A.firedAtWall = performance.now();
  A.fired = {
    nodeIndex: k,
    from,
    to,
    dx: to.x - from.x,
    dy: to.y - from.y,
    magnitude: Math.hypot(to.x - from.x, to.y - from.y),
    triggerRadius: A.plan.trig,
    cursorAtTrigger: { x: p.x, y: p.y },
  };
  A.msg = 'Perturbatie! Urmareste nodul deplasat...';
  A.cb.onPerturbation?.(A.fired, p.t);
}

function move(p) {
  const prev = A.points[A.points.length - 1];

  // Ignore duplicate or out-of-order timestamps (mobile getCoalescedEvents quirk).
  if (p.t <= prev.t) return;

  A.points.push(p);

  // 1) Interior-node perturbation: in Step 2, trigger as soon as user has visited 2 nodes
  //    and approaches an unvisited interior node (the 3rd node, or 4th as fallback).
  if (A.step === 2 && !A.fired && A.order.length >= 2) {
    let bestK = -1;
    let bestDist = Infinity;
    for (let j = 0; j < 4; j++) {
      if (A.order.includes(j)) continue;
      const d = distSeg(prev, p, A.nodesCur[j]);
      if (d < A.plan.trig && d > A.hit + 6 && d < bestDist) {
        bestDist = d;
        bestK = j;
      }
    }
    if (bestK >= 0) fire(bestK, p);
  }

  // 2) Segment-based node hit detection so fast sweeps never skip a node.
  for (let j = 0; j < 4; j++) {
    if (!A.order.includes(j) && distSeg(prev, p, A.nodesCur[j]) <= A.hit) A.order.push(j);
  }

  // 3) Finish promptly once all 4 nodes are visited (no sluggish hold delay).
  if (A.order.length === 4 && A.reachedAt == null) {
    A.reachedAt = p.t;
    A.finishTimer = setTimeout(finishStroke, 90);
  }
  if (A.reachedAt != null && p.t - A.reachedAt >= 60) finishStroke();

  A.cb.onPoint?.(p, { state: getState() });
}

function finishStroke() {
  clearTimeout(A.finishTimer);
  A.finishTimer = 0;
  if (!A.active) return;
  A.active = false;

  const complete = A.order.length === 4 && (A.step === 1 || A.fired);
  if (!complete) {
    A.msg =
      A.order.length < 4
        ? `Linia s-a intrerupt inainte de ultimul nod. Reincearca Pasul ${A.step}.`
        : 'Perturbatia nu s-a declansat. Reincearca Pasul 2.';
    Object.assign(A, { points: [], order: [], fired: null, pertTime: null, nodesCur: A.nodes.map((n) => ({ ...n })) });
    emitState();
    return;
  }

  A.passes[A.step] = A.points;
  A.orders[A.step] = A.order.slice();
  A.points = [];
  A.step += 1;

  if (A.step === 3) {
    A.msg = 'Date capturate.';
    A.telemetry = buildTelemetry();
    emitState();
    A.cb.onComplete?.(A.telemetry);
  } else {
    A.nodesCur = A.nodes.map((n) => ({ ...n }));
    A.msg = 'Pasul 1 gata. Repeta: uneste din nou nodurile.';
    emitState();
  }
}

// Construieste payload-ul JSON trimis spre biometrics-engine.js (P1) / verify.js (P3)
function buildTelemetry(label) {
  const all = [...A.passes[1], ...A.passes[2]];
  let lo = 1;
  let hi = 0;
  for (const p of all) {
    if (p.pressure < lo) lo = p.pressure;
    if (p.pressure > hi) hi = p.pressure;
  }
  return {
    version: 1,
    complete: A.step === 3,
    label: label || undefined,
    seed: A.seed,
    canvas: { width: A.w, height: A.h, dpr: A.dpr },
    nodes: A.nodes.map((n) => ({ ...n })),
    nodesNorm: A.nodesNorm.map((n) => ({ ...n })),
    order1: A.orders[1],
    order2: A.orders[2],
    perturbationTime: A.pertTime,
    perturbation: A.fired,
    pass1: A.passes[1],
    pass2: A.passes[2],
    meta: {
      pointerTypes: [...new Set(all.map((p) => p.pointerType))],
      pressureRange: all.length ? [lo, hi] : null,
      coalescedPoints: A.stats.coalescedPoints,
      plainPoints: A.stats.plainPoints,
      synthetic: A.synthUsed,
    },
  };
}

/* ───────────── Randare 2D (Heatmap, Noduri, HUD) ───────────── */

function loop() {
  if (!A) return;
  draw();
  A.raf = requestAnimationFrame(loop);
}

function draw() {
  const c = A.ctx;
  c.setTransform(A.dpr, 0, 0, A.dpr, 0, 0);
  c.fillStyle = PALETTE.bg;
  c.fillRect(0, 0, A.w, A.h);

  if (A.xray && A.step === 3) {
    drawXRay();
  } else if (A.step === 3) {
    // Result overlay matching mentor-reviewed prototype: Pass 1 (cyan), Pass 2 (magenta) + AI Shadow.
    c.save();
    c.setLineDash([6, 6]);
    polyline(A.orders[1].map((j) => A.nodes[j]), 'rgba(148,163,184,0.42)', 1.6);
    c.restore();
    polyline(A.passes[1], 'rgba(34,211,238,0.75)', 2.5);
    polyline(A.passes[2], 'rgba(255,45,149,0.88)', 2.8);
  } else {
    if (A.step >= 2) drawHeat(A.passes[1], 0.2);
    drawHeat(A.active ? A.points : [], 1);
  }
  // Draw ghost ring & displacement vector when perturbation fires
  if (A.fired && A.step >= 2) {
    c.save();
    c.setLineDash([4, 4]);
    c.strokeStyle = 'rgba(255,163,26,0.75)';
    c.lineWidth = 1.6;
    c.beginPath();
    c.arc(A.fired.from.x, A.fired.from.y, A.r * 0.85, 0, TAU);
    c.stroke();
    c.setLineDash([]);
    c.beginPath();
    c.moveTo(A.fired.from.x, A.fired.from.y);
    c.lineTo(A.fired.to.x, A.fired.to.y);
    c.stroke();
    c.restore();
  }
  drawNodes();
  drawHud();
}

// Harta termica: culoare = viteza (cyan lent -> magenta rapid), grosime = presiune
function drawHeat(pts, alpha) {
  if (pts.length < 2) return;
  const c = A.ctx;
  const sp = smoothSpeeds(pts);
  let vMax = 0.3;
  for (const v of sp) if (v > vMax) vMax = v;
  const byPressure = pressureVaries(pts);
  c.lineCap = 'round';
  c.lineJoin = 'round';
  for (let i = 1; i < pts.length; i++) {
    const vn = clamp(sp[i] / vMax, 0, 1);
    c.strokeStyle = `hsla(${190 + 140 * vn},100%,60%,${alpha})`;
    c.lineWidth = byPressure ? 1.5 + 6 * clamp(pts[i].pressure, 0, 1) : 3.5;
    c.beginPath();
    c.moveTo(pts[i - 1].x, pts[i - 1].y);
    c.lineTo(pts[i].x, pts[i].y);
    c.stroke();
  }
}

function drawNodes() {
  const c = A.ctx;
  const now = performance.now();
  A.nodesCur.forEach((n, j) => {
    const visited = A.step === 3 || (A.active && A.order.includes(j));
    const color = visited ? PALETTE.magenta : PALETTE.cyan;
    const pulse = !A.active && !visited ? 1 + 0.08 * Math.sin(now / 400 + j) : 1;
    const g = c.createRadialGradient(n.x, n.y, 0, n.x, n.y, A.r * 2.4);
    g.addColorStop(0, color + '66');
    g.addColorStop(1, color + '00');
    c.fillStyle = g;
    c.beginPath();
    c.arc(n.x, n.y, A.r * 2.4, 0, TAU);
    c.fill();
    c.strokeStyle = color;
    c.lineWidth = 2;
    c.beginPath();
    c.arc(n.x, n.y, A.r * pulse, 0, TAU);
    c.stroke();
    c.fillStyle = color;
    c.beginPath();
    c.arc(n.x, n.y, A.r * 0.3, 0, TAU);
    c.fill();

    // Efect vizual de unda la momentul declansarii perturbatiei
    if (A.fired && A.fired.nodeIndex === j) {
      const age = now - A.firedAtWall;
      if (age < 500) {
        c.strokeStyle = `rgba(255,255,255,${1 - age / 500})`;
        c.beginPath();
        c.arc(n.x, n.y, A.r * (1 + age / 200), 0, TAU);
        c.stroke();
      }
    }
  });
}

function drawHud() {
  if (!A.hud) return;
  const c = A.ctx;
  c.font = '13px system-ui, sans-serif';
  c.textBaseline = 'top';
  c.textAlign = 'left';
  c.fillStyle = 'rgba(230,240,255,0.85)';
  const maxW = A.w - 110;
  let line = '';
  let y = 10;
  for (const word of A.msg.split(' ')) {
    const test = line ? `${line} ${word}` : word;
    if (c.measureText(test).width > maxW && line) {
      c.fillText(line, 12, y);
      y += 17;
      line = word;
    } else line = test;
  }
  c.fillText(line, 12, y);
  c.textAlign = 'right';
  c.fillStyle = PALETTE.orange;
  c.fillText(A.step === 3 ? 'Rezultat' : `Pasul ${A.step}/2`, A.w - 12, 10);
}

/* ───────────── Modul X-Ray (suprapunere + grafice viteza/presiune) ───────────── */

function polyline(pts, color, width) {
  if (pts.length < 2) return;
  const c = A.ctx;
  c.strokeStyle = color;
  c.lineWidth = width;
  c.lineJoin = 'round';
  c.beginPath();
  pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
  c.stroke();
}

function drawXRay() {
  const c = A.ctx;
  // Linii punctate = traiectoria geometrica ideala (umbra AI)
  c.save();
  c.setLineDash([6, 6]);
  polyline(A.orders[1].map((j) => A.nodes[j]), 'rgba(255,255,255,0.22)', 1.5);
  polyline(A.orders[2].map((j) => A.nodesCur[j]), 'rgba(255,255,255,0.5)', 1.5);
  c.restore();
  // Traseele reale suprapuse
  polyline(A.passes[1], 'rgba(34,211,238,0.85)', 2);
  polyline(A.passes[2], 'rgba(255,45,149,0.85)', 2);
  drawGraph();
}

function drawGraph() {
  const c = A.ctx;
  const gh = Math.min(150, A.h * 0.26);
  const gx = 12;
  const gy = A.h - gh - 10;
  const gw = A.w - 24;
  c.fillStyle = 'rgba(255,255,255,0.05)';
  c.fillRect(gx, gy, gw, gh);

  const [p1, p2] = [A.passes[1], A.passes[2]];
  const dur = (p) => p[p.length - 1].t - p[0].t || 1;
  const tMax = Math.max(dur(p1), dur(p2));
  const s1 = smoothSpeeds(p1);
  const s2 = smoothSpeeds(p2);
  const vMax = Math.max(0.3, ...s1, ...s2);

  const plot = (pts, vals, color, norm) => {
    c.strokeStyle = color;
    c.lineWidth = 1.5;
    c.beginPath();
    pts.forEach((p, i) => {
      const x = gx + ((p.t - pts[0].t) / tMax) * gw;
      const y = gy + gh - 6 - clamp(vals[i] / norm, 0, 1) * (gh - 14);
      i ? c.lineTo(x, y) : c.moveTo(x, y);
    });
    c.stroke();
  };

  plot(p1, s1, PALETTE.cyan, vMax);
  plot(p2, s2, PALETTE.magenta, vMax);
  if (pressureVaries(p2)) plot(p2, p2.map((p) => p.pressure), PALETTE.orange, 1);

  // Linia verticala marcheaza momentul exact al perturbatiei
  if (A.pertTime != null) {
    const x = gx + ((A.pertTime - p2[0].t) / tMax) * gw;
    c.save();
    c.setLineDash([4, 4]);
    c.strokeStyle = 'rgba(255,255,255,0.7)';
    c.beginPath();
    c.moveTo(x, gy);
    c.lineTo(x, gy + gh);
    c.stroke();
    c.restore();
  }

  c.font = '11px system-ui, sans-serif';
  c.textAlign = 'left';
  c.textBaseline = 'top';
  c.fillStyle = 'rgba(230,240,255,0.7)';
  c.fillText('viteza: pasul 1 (cyan), pasul 2 (magenta) · presiune (portocaliu) · linie alba = perturbatie', gx + 6, gy + 4, gw - 12);
}