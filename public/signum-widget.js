/**
 * SIGNUM 2080 — Drop-in Proof of Human Intent Web Component (<signum-verify>)
 *
 * Self-contained, Shadow-DOM encapsulated widget (Friendly-Captcha-style).
 * Zero external dependencies. Works in any HTML form, React, Vue, or plain JS.
 *
 * Usage (2 lines):
 *   <script type="module" src="https://your-signum-gateway.workers.dev/signum-widget.js"></script>
 *   <signum-verify></signum-verify>
 *
 * Optional attributes:
 *   api-base="https://..."   Override SIGNUM Edge Gateway origin (auto-detected from script URL)
 *   name="signum-pohi-token" Form field name submitted with FormData
 *   theme="dark|light"       Visual theme (default: "dark")
 *   label="Verify you're human" Custom widget title
 *
 * Events (bubble & composed):
 *   signum:verified  detail: { token, tokenExpiresAt, verdict, overallScore, result }
 *   signum:blocked   detail: { verdict, overallScore, error, result }
 *   signum:retry     detail: { verdict, overallScore, result }
 *   signum:error     detail: { error }
 *   signum:reset     detail: {}
 */

const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;

const DEFAULT_API_BASE = (() => {
  try {
    return new URL(import.meta.url).origin;
  } catch {
    return '';
  }
})();

/* ───────────── Deterministic PRNG & Geometry (per-instance safe) ───────────── */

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

function rngFromSeed(seed) {
  return mulberry32(xmur3(String(seed)));
}

function generateFallbackNodes(seed) {
  const rng = rngFromSeed(`${seed}:nodes`);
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
  return [
    { x: 0.2, y: 0.3 },
    { x: 0.75, y: 0.2 },
    { x: 0.8, y: 0.75 },
    { x: 0.3, y: 0.8 }
  ];
}

function distSeg(a, b, c) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? clamp(((c.x - a.x) * dx + (c.y - a.y) * dy) / l2, 0, 1) : 0;
  return Math.hypot(a.x + t * dx - c.x, a.y + t * dy - c.y);
}

function smoothSpeeds(pts, k = 3) {
  return pts.map((p, i) => {
    const q = pts[Math.max(0, i - k)];
    return Math.hypot(p.x - q.x, p.y - q.y) / Math.max(1, p.t - q.t);
  });
}

function pressureVaries(pts) {
  let lo = 1;
  let hi = 0;
  for (const p of pts) {
    if (p.pressure < lo) lo = p.pressure;
    if (p.pressure > hi) hi = p.pressure;
  }
  return hi - lo > 0.02;
}

/* ───────────── Instance-Scoped 2D Biometric Canvas Arena ───────────── */

const PALETTE = { bg: '#070a12', cyan: '#22d3ee', magenta: '#ff2d95', orange: '#ffa31a' };

class SignumArena {
  constructor(canvas, config = {}, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks;
    this.raf = 0;
    this.finishTimer = 0;
    this.destroyed = false;

    const s = canvas.style;
    s.touchAction = 'none';
    s.overscrollBehavior = 'none';
    s.userSelect = 'none';
    s.webkitUserSelect = 'none';
    s.webkitTouchCallout = 'none';

    this._bindEvents();
    this.setup(config);

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        if (this.destroyed) return;
        const r = this.canvas.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) return;
        if (Math.abs(r.width - this.w) < 1 && Math.abs(r.height - this.h) < 1) return;
        this._layout();
        this.resetSession();
      });
      this.ro.observe(canvas);
    }

    this._loop();
  }

  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.finishTimer);
    this.ro?.disconnect();
    for (const [type, fn] of Object.entries(this._listeners || {})) {
      this.canvas.removeEventListener(type, fn);
    }
  }

  setup(config = {}) {
    this.seed = String(config.seed ?? Date.now().toString(36));
    this.nodesNorm =
      Array.isArray(config.nodes) && config.nodes.length === 4
        ? config.nodes.map((n) => ({ x: n.x ?? n.rx, y: n.y ?? n.ry }))
        : generateFallbackNodes(this.seed);
    this.pc = { minPx: 34, maxPx: 46, trigMinPx: 85, trigMaxPx: 115, ...(config.perturbationConfig || {}) };
    this._layout();
    this.resetSession();
  }

  _layout() {
    const r = this.canvas.getBoundingClientRect();
    this.w = Math.max(1, r.width || 640);
    this.h = Math.max(1, r.height || 340);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.nodes = this.nodesNorm.map((n) => ({ x: n.x * this.w, y: n.y * this.h }));
    this.r = Math.max(16, Math.min(this.w, this.h) * 0.036);
    this.hit = this.r * 1.6;
    const scale = clamp(Math.min(this.w, this.h) / 700, 0.7, 1.3);
    const rng = rngFromSeed(`${this.seed}:pert`);
    this.plan = {
      angle: rng() * TAU,
      mag: lerp(this.pc.minPx, this.pc.maxPx, rng()) * scale,
      trig: lerp(this.pc.trigMinPx, this.pc.trigMaxPx, rng()) * scale
    };
  }

  resetSession() {
    clearTimeout(this.finishTimer);
    this.step = 1;
    this.active = false;
    this.stats = { coalescedPoints: 0, plainPoints: 0 };
    this.points = [];
    this.order = [];
    this.passes = { 1: [], 2: [] };
    this.orders = { 1: [], 2: [] };
    this.nodesCur = this.nodes.map((n) => ({ ...n }));
    this.fired = null;
    this.firedAtWall = 0;
    this.pertTime = null;
    this.reachedAt = null;
    this.finishTimer = 0;
    this.pointerId = null;
    this._emitState();
  }

  _getState() {
    return this.step === 3 ? 'RESULT' : this.active ? `PASS_${this.step}` : 'IDLE';
  }

  _emitState() {
    this.cb.onStateChange?.({ state: this._getState(), step: this.step });
  }

  _bindEvents() {
    const c = this.canvas;
    const toPt = (ev, rect, fallbackPressure = 0.5) => {
      const rawP = typeof ev.pressure === 'number' && !Number.isNaN(ev.pressure) ? ev.pressure : fallbackPressure;
      return {
        x: ev.clientX - rect.left,
        y: ev.clientY - rect.top,
        t: ev.timeStamp,
        pressure: rawP > 0 ? rawP : fallbackPressure,
        pointerType: ev.pointerType
      };
    };

    this._listeners = {
      pointerdown: (ev) => {
        if (!ev.isPrimary) return;
        ev.preventDefault();
        const baseP = ev.pressure > 0 ? ev.pressure : 0.5;
        if (this._begin(toPt(ev, c.getBoundingClientRect(), baseP))) {
          this.pointerId = ev.pointerId;
          try {
            c.setPointerCapture(ev.pointerId);
          } catch (_) {}
        }
      },
      pointermove: (ev) => {
        if (!this.active || ev.pointerId !== this.pointerId) return;
        ev.preventDefault();
        const rect = c.getBoundingClientRect();
        const co = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
        const list = co.length ? co : [ev];
        const parentP = ev.pressure > 0 ? ev.pressure : 0.5;
        if (co.length) this.stats.coalescedPoints += co.length;
        else this.stats.plainPoints += 1;
        for (const e of list) {
          if (!this.active) break;
          this._move(toPt(e, rect, parentP));
        }
      },
      pointerup: (ev) => {
        if (ev.pointerId === this.pointerId && this.active) this._finishStroke();
      },
      pointercancel: (ev) => {
        if (ev.pointerId === this.pointerId && this.active) this._finishStroke();
      },
      contextmenu: (ev) => ev.preventDefault()
    };

    for (const [type, fn] of Object.entries(this._listeners)) {
      c.addEventListener(type, fn, { passive: false });
    }
  }

  _nodeAt(p) {
    let best = -1;
    let bd = this.hit;
    this.nodesCur.forEach((n, i) => {
      const d = Math.hypot(p.x - n.x, p.y - n.y);
      if (d <= bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }

  _begin(p) {
    if (this.active || this.step > 2) return false;
    const i = this._nodeAt(p);
    if (i < 0) return false;
    this.active = true;
    this.points = [p];
    this.order = [i];
    this.fired = null;
    this.pertTime = null;
    this.reachedAt = null;
    this.nodesCur = this.nodes.map((n) => ({ ...n }));
    this._emitState();
    return true;
  }

  _targetFor(from, approachVec = null) {
    const { angle, mag } = this.plan;
    const m = this.r * 1.8;
    let candidates = [angle, angle + Math.PI];

    if (approachVec && Math.hypot(approachVec.x, approachVec.y) > 4) {
      const baseAngle = Math.atan2(approachVec.y, approachVec.x);
      const sign = angle > Math.PI ? 1 : -1;
      candidates = [baseAngle + sign * (Math.PI / 2), baseAngle - sign * (Math.PI / 2)];
    }

    for (const a of candidates) {
      const to = { x: from.x + Math.cos(a) * mag, y: from.y + Math.sin(a) * mag };
      if (to.x >= m && to.x <= this.w - m && to.y >= m && to.y <= this.h - m) return to;
    }
    const dirX = from.x > this.w / 2 ? -1 : 1;
    const dirY = from.y > this.h / 2 ? -1 : 1;
    return {
      x: clamp(from.x + dirX * mag * 0.75, m, this.w - m),
      y: clamp(from.y + dirY * mag * 0.65, m, this.h - m)
    };
  }

  _fire(k, p) {
    const from = { ...this.nodesCur[k] };
    const refIdx = Math.max(0, this.points.length - 5);
    const refPt = this.points[refIdx] || p;
    const to = this._targetFor(from, { x: p.x - refPt.x, y: p.y - refPt.y });
    this.nodesCur[k] = to;
    this.pertTime = p.t;
    this.firedAtWall = performance.now();
    this.fired = {
      nodeIndex: k,
      from,
      to,
      dx: to.x - from.x,
      dy: to.y - from.y,
      magnitude: Math.hypot(to.x - from.x, to.y - from.y),
      triggerRadius: this.plan.trig,
      cursorAtTrigger: { x: p.x, y: p.y }
    };
    this.cb.onPerturbation?.(this.fired, p.t);
  }

  _move(p) {
    const prev = this.points[this.points.length - 1];
    if (p.t <= prev.t) return;
    this.points.push(p);

    if (this.step === 2 && !this.fired && this.order.length >= 2) {
      let bestK = -1;
      let bestDist = Infinity;
      for (let j = 0; j < 4; j++) {
        if (this.order.includes(j)) continue;
        const d = distSeg(prev, p, this.nodesCur[j]);
        if (d < this.plan.trig && d > this.hit + 6 && d < bestDist) {
          bestDist = d;
          bestK = j;
        }
      }
      if (bestK >= 0) this._fire(bestK, p);
    }

    for (let j = 0; j < 4; j++) {
      if (!this.order.includes(j) && distSeg(prev, p, this.nodesCur[j]) <= this.hit) {
        this.order.push(j);
      }
    }

    if (this.order.length === 4 && this.reachedAt == null) {
      this.reachedAt = p.t;
      this.finishTimer = setTimeout(() => this._finishStroke(), 90);
    }
    if (this.reachedAt != null && p.t - this.reachedAt >= 60) {
      this._finishStroke();
    }
  }

  _finishStroke() {
    clearTimeout(this.finishTimer);
    this.finishTimer = 0;
    if (!this.active) return;
    this.active = false;

    const complete = this.order.length === 4 && (this.step === 1 || this.fired);
    if (!complete) {
      this.points = [];
      this.order = [];
      this.fired = null;
      this.pertTime = null;
      this.nodesCur = this.nodes.map((n) => ({ ...n }));
      this._emitState();
      this.cb.onIncomplete?.(this.step);
      return;
    }

    this.passes[this.step] = this.points;
    this.orders[this.step] = this.order.slice();
    this.points = [];
    this.step += 1;

    if (this.step === 3) {
      this._emitState();
      this.cb.onComplete?.(this._buildTelemetry());
    } else {
      this.nodesCur = this.nodes.map((n) => ({ ...n }));
      this._emitState();
    }
  }

  _buildTelemetry() {
    return {
      version: 1,
      complete: this.step === 3,
      seed: this.seed,
      canvas: { width: this.w, height: this.h, dpr: this.dpr },
      nodes: this.nodes.map((n) => ({ ...n })),
      nodesNorm: this.nodesNorm.map((n) => ({ ...n })),
      order1: this.orders[1],
      order2: this.orders[2],
      perturbationTime: this.pertTime,
      perturbation: this.fired,
      pass1: this.passes[1],
      pass2: this.passes[2]
    };
  }

  _loop() {
    if (this.destroyed) return;
    this._draw();
    this.raf = requestAnimationFrame(() => this._loop());
  }

  _draw() {
    const c = this.ctx;
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.fillStyle = PALETTE.bg;
    c.fillRect(0, 0, this.w, this.h);

    if (this.step === 3) {
      c.save();
      c.setLineDash([6, 6]);
      this._polyline(this.orders[1].map((j) => this.nodes[j]), 'rgba(148,163,184,0.42)', 1.6);
      c.restore();
      this._polyline(this.passes[1], 'rgba(34,211,238,0.75)', 2.5);
      this._polyline(this.passes[2], 'rgba(255,45,149,0.88)', 2.8);
    } else {
      if (this.step >= 2) this._drawHeat(this.passes[1], 0.2);
      this._drawHeat(this.active ? this.points : [], 1);
    }

    if (this.fired && this.step >= 2) {
      c.save();
      c.setLineDash([4, 4]);
      c.strokeStyle = 'rgba(255,163,26,0.75)';
      c.lineWidth = 1.6;
      c.beginPath();
      c.arc(this.fired.from.x, this.fired.from.y, this.r * 0.85, 0, TAU);
      c.stroke();
      c.setLineDash([]);
      c.beginPath();
      c.moveTo(this.fired.from.x, this.fired.from.y);
      c.lineTo(this.fired.to.x, this.fired.to.y);
      c.stroke();
      c.restore();
    }

    this._drawNodes();
  }

  _polyline(pts, color, width) {
    if (!pts || pts.length < 2) return;
    const c = this.ctx;
    c.strokeStyle = color;
    c.lineWidth = width;
    c.lineJoin = 'round';
    c.beginPath();
    pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
    c.stroke();
  }

  _drawHeat(pts, alpha) {
    if (pts.length < 2) return;
    const c = this.ctx;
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

  _drawNodes() {
    const c = this.ctx;
    const now = performance.now();
    this.nodesCur.forEach((n, j) => {
      const visited = this.step === 3 || (this.active && this.order.includes(j));
      const color = visited ? PALETTE.magenta : PALETTE.cyan;
      const pulse = !this.active && !visited ? 1 + 0.08 * Math.sin(now / 400 + j) : 1;
      const g = c.createRadialGradient(n.x, n.y, 0, n.x, n.y, this.r * 2.4);
      g.addColorStop(0, `${color}66`);
      g.addColorStop(1, `${color}00`);
      c.fillStyle = g;
      c.beginPath();
      c.arc(n.x, n.y, this.r * 2.4, 0, TAU);
      c.fill();
      c.strokeStyle = color;
      c.lineWidth = 2;
      c.beginPath();
      c.arc(n.x, n.y, this.r * pulse, 0, TAU);
      c.stroke();
      c.fillStyle = color;
      c.beginPath();
      c.arc(n.x, n.y, this.r * 0.3, 0, TAU);
      c.fill();

      if (this.fired && this.fired.nodeIndex === j) {
        const age = now - this.firedAtWall;
        if (age < 500) {
          c.strokeStyle = `rgba(255,255,255,${1 - age / 500})`;
          c.beginPath();
          c.arc(n.x, n.y, this.r * (1 + age / 200), 0, TAU);
          c.stroke();
        }
      }
    });
  }
}

/* ───────────── Shadow DOM Styles & Markup ───────────── */

const WIDGET_CSS = `
  :host {
    display: block;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    -webkit-font-smoothing: antialiased;
    --sg-bg: #1b1d24;
    --sg-bg-hover: #21242e;
    --sg-surface: #15171e;
    --sg-modal-bg: #1e2028;
    --sg-border: #383b47;
    --sg-text: #f3f4f6;
    --sg-sub: #9ca3af;
    --sg-muted: #6b7280;
    --sg-accent: #378ef0;
    --sg-accent-soft: rgba(55, 142, 240, 0.16);
    --sg-positive: #2d9d78;
    --sg-positive-bright: #34d399;
    --sg-positive-soft: rgba(45, 157, 120, 0.14);
    --sg-negative: #e34850;
    --sg-negative-bright: #f87171;
    --sg-negative-soft: rgba(227, 72, 80, 0.14);
    --sg-notice: #e68619;
    --sg-notice-soft: rgba(230, 134, 25, 0.15);
  }

  :host([theme="light"]) {
    --sg-bg: #ffffff;
    --sg-bg-hover: #f8fafc;
    --sg-surface: #f1f5f9;
    --sg-modal-bg: #ffffff;
    --sg-border: #cbd5e1;
    --sg-text: #0f172a;
    --sg-sub: #475569;
    --sg-muted: #64748b;
  }

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  .fc-widget {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    min-height: 68px;
    border-radius: 10px;
    border: 1.5px solid var(--sg-border);
    background: var(--sg-bg);
    cursor: pointer;
    transition: border-color 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
    user-select: none;
  }

  .fc-widget:hover {
    border-color: var(--sg-accent);
    background: var(--sg-bg-hover);
  }

  .fc-widget:focus-visible {
    outline: 2px solid var(--sg-accent);
    outline-offset: 2px;
  }

  .fc-widget.state-human {
    border-color: var(--sg-positive);
    background: var(--sg-positive-soft);
    cursor: default;
  }

  .fc-widget.state-bot {
    border-color: var(--sg-negative);
    background: var(--sg-negative-soft);
    animation: sgShake 0.42s ease;
  }

  .fc-widget.state-retry {
    border-color: var(--sg-notice);
    background: var(--sg-notice-soft);
  }

  .fc-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }

  .fc-icon-box {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    border: 2px solid var(--sg-muted);
    background: var(--sg-surface);
    display: grid;
    place-items: center;
    flex-shrink: 0;
    transition: all 0.2s ease;
  }

  .fc-widget:hover .fc-icon-box { border-color: var(--sg-accent); }
  .fc-widget.state-human .fc-icon-box { border-color: var(--sg-positive-bright); background: var(--sg-positive-soft); }
  .fc-widget.state-bot .fc-icon-box { border-color: var(--sg-negative-bright); background: var(--sg-negative-soft); }
  .fc-widget.state-retry .fc-icon-box { border-color: var(--sg-notice); background: var(--sg-notice-soft); }

  .fc-text-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--sg-text);
    line-height: 1.3;
  }

  .fc-text-sub {
    font-size: 11px;
    color: var(--sg-sub);
    margin-top: 1px;
  }

  .fc-brand {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    flex-shrink: 0;
    line-height: 1.15;
  }

  .fc-brand-name {
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: var(--sg-sub);
  }

  .fc-brand-privacy {
    font-size: 10px;
    color: var(--sg-muted);
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(8, 10, 16, 0.76);
    backdrop-filter: blur(6px);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 2147483000;
  }

  .modal-backdrop.is-open {
    display: flex;
    animation: sgFadeIn 0.18s ease;
  }

  .verify-modal {
    width: 100%;
    max-width: 660px;
    background: var(--sg-modal-bg);
    border: 1px solid var(--sg-border);
    border-radius: 16px;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.6);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    animation: sgPop 0.2s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .modal-head {
    padding: 14px 18px;
    border-bottom: 1px solid var(--sg-border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .modal-title {
    font-size: 15px;
    font-weight: 700;
    color: var(--sg-text);
  }

  .modal-sub {
    font-size: 12px;
    color: var(--sg-sub);
    margin-top: 2px;
  }

  .modal-steps {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .sg-badge {
    display: inline-flex;
    align-items: center;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--sg-accent-soft);
    color: #60a5fa;
  }

  .sg-badge.notice { background: var(--sg-notice-soft); color: #f59e0b; }
  .sg-badge.positive { background: var(--sg-positive-soft); color: var(--sg-positive-bright); }

  .sg-btn {
    appearance: none;
    border: 1px solid var(--sg-border);
    background: var(--sg-bg);
    color: var(--sg-text);
    border-radius: 8px;
    padding: 5px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s ease, border-color 0.15s ease;
  }

  .sg-btn:hover { border-color: var(--sg-accent); background: var(--sg-bg-hover); }
  .sg-btn.quiet { background: transparent; border-color: transparent; color: var(--sg-sub); }
  .sg-btn.quiet:hover { color: var(--sg-text); background: rgba(128, 128, 128, 0.12); }

  .arena-box {
    position: relative;
    width: 100%;
    height: 360px;
    background: #070a12;
  }

  @media (max-width: 540px) {
    .arena-box { height: 300px; }
  }

  canvas {
    width: 100%;
    height: 100%;
    display: block;
    cursor: crosshair;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .arena-pill {
    position: absolute;
    top: 12px;
    left: 14px;
    font-size: 12px;
    font-weight: 600;
    padding: 5px 11px;
    border-radius: 999px;
    background: rgba(15, 18, 28, 0.86);
    border: 1px solid #383b47;
    color: #e5e7eb;
    pointer-events: none;
  }

  .arena-pill.notice {
    border-color: var(--sg-notice);
    color: #f6a953;
  }

  .popup-result-overlay {
    position: absolute;
    inset: 0;
    background: rgba(9, 12, 20, 0.88);
    backdrop-filter: blur(4px);
    display: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    z-index: 5;
  }

  .popup-result-overlay.visible {
    display: flex;
    animation: sgFadeIn 0.2s ease;
  }

  .popup-result-overlay.shake {
    animation: sgFadeIn 0.2s ease, sgShake 0.42s ease;
  }

  .result-svg { width: 76px; height: 76px; }
  .result-svg .ring { stroke-dasharray: 226; stroke-dashoffset: 226; animation: sgDraw 0.42s ease forwards; }
  .result-svg .mark { stroke-dasharray: 120; stroke-dashoffset: 120; animation: sgDraw 0.34s 0.22s ease forwards; }

  .popup-result-title { font-size: 18px; font-weight: 700; color: #f9fafb; }
  .popup-result-sub { font-size: 13px; color: #cbd5e1; text-align: center; max-width: 400px; padding: 0 16px; }

  .modal-foot {
    padding: 11px 18px;
    border-top: 1px solid var(--sg-border);
    background: var(--sg-surface);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .modal-legend { font-size: 11px; color: var(--sg-muted); }
  .modal-actions { display: flex; gap: 6px; }

  .spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--sg-accent-soft);
    border-top-color: var(--sg-accent);
    border-radius: 50%;
    animation: sgSpin 0.7s linear infinite;
  }

  @keyframes sgFadeIn { from { opacity: 0; } to { opacity: 1; } }
  @keyframes sgPop { from { opacity: 0; transform: scale(0.95) translateY(8px); } to { opacity: 1; transform: scale(1) translateY(0); } }
  @keyframes sgShake { 0%, 100% { transform: translateX(0); } 20%, 60% { transform: translateX(-6px); } 40%, 80% { transform: translateX(6px); } }
  @keyframes sgDraw { to { stroke-dashoffset: 0; } }
  @keyframes sgSpin { to { transform: rotate(360deg); } }
`;

const IDLE_ICON_SVG = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#9696a6" stroke-width="2.2" stroke-linecap="round">
    <circle cx="12" cy="12" r="8" stroke-dasharray="4 3" />
    <circle cx="12" cy="12" r="2.5" fill="#378ef0" stroke="none" />
  </svg>
`;

const CHECK_ICON_SVG = `
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M5 13l4 4L19 7" />
  </svg>
`;

const CROSS_ICON_SVG = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#f87171" stroke-width="2.8" stroke-linecap="round">
    <path d="M6 6l12 12M18 6l-12 12" />
  </svg>
`;

const RETRY_ICON_SVG = `
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#e68619" stroke-width="2.6" stroke-linecap="round">
    <path d="M12 8v5M12 16.5h.01" />
  </svg>
`;

function buildOverlaySvg(type) {
  if (type === 'human') {
    return `
      <svg class="result-svg" viewBox="0 0 80 80" fill="none">
        <circle class="ring" cx="40" cy="40" r="34" stroke="#34d399" stroke-width="4" />
        <path class="mark" d="M25 41l10 10 20-22" stroke="#34d399" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>`;
  }
  if (type === 'retry') {
    return `
      <svg class="result-svg" viewBox="0 0 80 80" fill="none">
        <circle class="ring" cx="40" cy="40" r="34" stroke="#e68619" stroke-width="4" />
        <path class="mark" d="M40 24v20M40 53v2" stroke="#e68619" stroke-width="5" stroke-linecap="round" />
      </svg>`;
  }
  return `
    <svg class="result-svg" viewBox="0 0 80 80" fill="none">
      <circle class="ring" cx="40" cy="40" r="34" stroke="#f87171" stroke-width="4" />
      <path class="mark" d="M28 28l24 24M52 28L28 52" stroke="#f87171" stroke-width="4.5" stroke-linecap="round" />
    </svg>`;
}

/* ───────────── Custom Element: <signum-verify> ───────────── */

export class SignumVerifyElement extends HTMLElement {
  static formAssociated = true;

  static get observedAttributes() {
    return ['api-base', 'name', 'theme', 'label'];
  }

  constructor() {
    super();
    this._internals = typeof this.attachInternals === 'function' ? this.attachInternals() : null;
    this._shadow = this.attachShadow({ mode: 'open' });

    this._token = '';
    this._tokenExpiresAt = 0;
    this._challenge = null;
    this._challengeConsumed = false;
    this._arena = null;
    this._closeTimer = 0;
    this._expiryTimer = 0;
    this._pendingResolve = null;

    this._render();
    this._bindUI();
  }

  get apiBase() {
    return (this.getAttribute('api-base') || DEFAULT_API_BASE || '').replace(/\/+$/, '');
  }

  get fieldName() {
    return this.getAttribute('name') || 'signum-pohi-token';
  }

  get token() {
    return this._token;
  }

  get value() {
    return this._token;
  }

  get verified() {
    return Boolean(this._token) && (!this._tokenExpiresAt || Date.now() < this._tokenExpiresAt);
  }

  connectedCallback() {
    if (!this.hasAttribute('name')) {
      this.setAttribute('name', 'signum-pohi-token');
    }
    this._syncFormValue();
    this._onKeyDown = (ev) => {
      if (ev.key === 'Escape' && this._els.backdrop.classList.contains('is-open')) {
        this.close();
      }
    };
    window.addEventListener('keydown', this._onKeyDown);
  }

  disconnectedCallback() {
    window.removeEventListener('keydown', this._onKeyDown);
    clearTimeout(this._closeTimer);
    clearTimeout(this._expiryTimer);
    this._arena?.destroy();
    this._arena = null;
    this._fallbackInput?.remove();
  }

  attributeChangedCallback(name) {
    if (!this._els) return;
    if (name === 'label' && !this.verified) {
      this._els.title.textContent = this.getAttribute('label') || "Verify you're human";
    }
    if (name === 'name') {
      this._syncFormValue();
    }
  }

  formResetCallback() {
    this.reset();
  }

  /* Public API */

  async open({ freshChallenge = false } = {}) {
    clearTimeout(this._closeTimer);
    this._els.overlay.className = 'popup-result-overlay';
    this._els.backdrop.classList.add('is-open');

    if (this._needsFreshChallenge(freshChallenge)) {
      this._els.pill.textContent = 'Loading challenge...';
      this._els.pill.className = 'arena-pill';
      this._challenge = await this._fetchChallenge();
    }

    await new Promise((r) => requestAnimationFrame(r));

    const config = this._buildArenaConfig(this._challenge);
    if (!this._arena) {
      this._arena = new SignumArena(this._els.canvas, config, {
        onStateChange: ({ step }) => this._updateStepUI(step),
        onPerturbation: () => {
          this._els.pill.textContent = 'Target shifted — follow the dot';
          this._els.pill.className = 'arena-pill notice';
        },
        onIncomplete: (step) => {
          this._els.pill.textContent = `Line interrupted — retry Step ${step}`;
          this._els.pill.className = 'arena-pill notice';
        },
        onComplete: (telemetry) => this._submitTelemetry(telemetry)
      });
    } else {
      this._arena.setup(config);
    }

    this._updateStepUI(1);
  }

  close() {
    clearTimeout(this._closeTimer);
    this._els.backdrop.classList.remove('is-open');
  }

  reset() {
    clearTimeout(this._closeTimer);
    clearTimeout(this._expiryTimer);
    this._token = '';
    this._tokenExpiresAt = 0;
    this._syncFormValue();

    this._els.widget.className = 'fc-widget';
    this._els.iconBox.innerHTML = IDLE_ICON_SVG;
    this._els.title.textContent = this.getAttribute('label') || "Verify you're human";
    this._els.sub.textContent = 'Quick check — no puzzles or tracking';

    this._emit('signum:reset', {});
  }

  verify() {
    return new Promise((resolve) => {
      this._pendingResolve = resolve;
      this.open({ freshChallenge: false });
    });
  }

  /* Internal rendering & state */

  _render() {
    const label = this.getAttribute('label') || "Verify you're human";
    this._shadow.innerHTML = `
      <style>${WIDGET_CSS}</style>
      <div class="fc-widget" part="widget" role="button" tabindex="0" aria-label="${label}">
        <div class="fc-left">
          <div class="fc-icon-box" part="icon">${IDLE_ICON_SVG}</div>
          <div>
            <div class="fc-text-title" part="title">${label}</div>
            <div class="fc-text-sub" part="subtitle">Quick check — no puzzles or tracking</div>
          </div>
        </div>
        <div class="fc-brand" part="brand">
          <span class="fc-brand-name">SIGNUM</span>
          <span class="fc-brand-privacy">Privacy · PoHI</span>
        </div>
      </div>

      <div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Human verification">
        <div class="verify-modal" part="modal">
          <div class="modal-head">
            <div>
              <div class="modal-title">Human check</div>
              <div class="modal-sub" data-el="prompt">
                Connect all <strong>4 dots</strong> in one smooth stroke, starting from any dot.
              </div>
            </div>
            <div class="modal-steps">
              <span class="sg-badge" data-el="stepBadge">Step 1 of 2</span>
              <button type="button" class="sg-btn quiet" data-el="btnClose" aria-label="Close">✕</button>
            </div>
          </div>

          <div class="arena-box">
            <canvas data-el="canvas"></canvas>
            <div class="arena-pill" data-el="pill">Step 1 — Draw naturally</div>
            <div class="popup-result-overlay" data-el="overlay">
              <div data-el="overlaySvg"></div>
              <div class="popup-result-title" data-el="overlayTitle"></div>
              <div class="popup-result-sub" data-el="overlaySub"></div>
            </div>
          </div>

          <div class="modal-foot">
            <span class="modal-legend">Blue = slower · Pink = faster · Orange = target shift</span>
            <div class="modal-actions">
              <button type="button" class="sg-btn" data-el="btnNew">New pattern</button>
              <button type="button" class="sg-btn quiet" data-el="btnReset">Reset</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const q = (sel) => this._shadow.querySelector(sel);
    this._els = {
      widget: q('.fc-widget'),
      iconBox: q('.fc-icon-box'),
      title: q('.fc-text-title'),
      sub: q('.fc-text-sub'),
      backdrop: q('.modal-backdrop'),
      prompt: q('[data-el="prompt"]'),
      stepBadge: q('[data-el="stepBadge"]'),
      btnClose: q('[data-el="btnClose"]'),
      canvas: q('[data-el="canvas"]'),
      pill: q('[data-el="pill"]'),
      overlay: q('[data-el="overlay"]'),
      overlaySvg: q('[data-el="overlaySvg"]'),
      overlayTitle: q('[data-el="overlayTitle"]'),
      overlaySub: q('[data-el="overlaySub"]'),
      btnNew: q('[data-el="btnNew"]'),
      btnReset: q('[data-el="btnReset"]')
    };
  }

  _bindUI() {
    const handleOpen = () => {
      if (this.verified) return;
      this.open({ freshChallenge: false });
    };

    this._els.widget.addEventListener('click', handleOpen);
    this._els.widget.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleOpen();
      }
    });

    this._els.btnClose.addEventListener('click', () => this.close());
    this._els.backdrop.addEventListener('click', (e) => {
      if (e.target === this._els.backdrop) this.close();
    });

    this._els.btnNew.addEventListener('click', async () => {
      this._els.overlay.className = 'popup-result-overlay';
      this._challenge = await this._fetchChallenge();
      this._arena?.setup(this._buildArenaConfig(this._challenge));
      this._updateStepUI(1);
    });

    this._els.btnReset.addEventListener('click', async () => {
      this._els.overlay.className = 'popup-result-overlay';
      if (this._needsFreshChallenge(false)) {
        this._challenge = await this._fetchChallenge();
        this._arena?.setup(this._buildArenaConfig(this._challenge));
      } else {
        this._arena?.resetSession();
      }
      this._updateStepUI(1);
    });
  }

  _needsFreshChallenge(forceNew = false) {
    const ch = this._challenge;
    const expired = Boolean(ch?.expiresAt && Date.now() >= ch.expiresAt - 5000);
    return forceNew || !ch || !ch.challengeToken || this._challengeConsumed || expired;
  }

  _buildArenaConfig(challenge) {
    return {
      seed: challenge?.seed || Date.now().toString(36),
      nodes: challenge?.nodes?.length === 4 ? challenge.nodes : undefined,
      perturbationConfig: challenge?.perturbationConfig
    };
  }

  async _fetchChallenge() {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(`${this.apiBase}/api/challenge`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this._challengeConsumed = false;
      return data;
    } catch (err) {
      this._challengeConsumed = false;
      this._emit('signum:error', { error: err?.message || 'Failed to load challenge' });
      return {
        challengeId: null,
        seed: Date.now().toString(36),
        challengeToken: null,
        expiresAt: 0
      };
    }
  }

  async _submitTelemetry(telemetry) {
    this._challengeConsumed = true;
    this._els.pill.textContent = 'Verifying on Cloudflare Edge...';
    this._els.pill.className = 'arena-pill';
    this._els.iconBox.innerHTML = '<span class="spinner"></span>';

    const p = telemetry.perturbation;
    const payload = {
      sessionHash: this._challenge?.challengeId || telemetry.seed,
      challengeId: this._challenge?.challengeId || null,
      challengeToken: this._challenge?.challengeToken || null,
      source: 'human',
      viewport: telemetry.canvas || { width: 660, height: 360 },
      nodes: (telemetry.nodes || []).map((n, i) => ({ id: i + 1, x: n.x, y: n.y, baseX: n.x, baseY: n.y })),
      shiftedNode: p
        ? {
            id: p.nodeIndex + 1,
            oldX: p.from.x,
            oldY: p.from.y,
            newX: p.to.x,
            newY: p.to.y,
            perturbationTime: telemetry.perturbationTime
          }
        : null,
      pass1: telemetry.pass1 || [],
      pass2: telemetry.pass2 || [],
      visitedOrder: (telemetry.order1 || []).map((idx) => idx + 1)
    };

    let result;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(`${this.apiBase}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      result = await res.json();
      if (!res.ok) {
        result = {
          verdict: 'BOT',
          isHuman: false,
          overallScore: 0,
          error: result?.error || `Verification rejected (HTTP ${res.status})`
        };
      }
    } catch (err) {
      result = {
        verdict: 'BOT',
        isHuman: false,
        overallScore: 0,
        error: 'Unable to reach SIGNUM Edge Gateway.'
      };
      this._emit('signum:error', { error: err?.message || result.error });
    }

    this._applyVerdict(result);
  }

  _applyVerdict(res) {
    const up = String(res.verdict || 'BOT').toUpperCase();
    const kind = up === 'HUMAN' ? 'human' : (up === 'RETRY' || up === 'AMBIGUOUS' ? 'retry' : 'bot');

    this._els.overlaySvg.innerHTML = buildOverlaySvg(kind);
    this._els.overlay.className = kind === 'bot' ? 'popup-result-overlay visible shake' : 'popup-result-overlay visible';

    if (kind === 'human' && res.token) {
      this._token = res.token;
      this._tokenExpiresAt = res.tokenExpiresAt || (Date.now() + 60000);
      this._syncFormValue();
      this._scheduleExpiry();

      this._els.overlayTitle.textContent = 'Verified human';
      this._els.overlaySub.textContent = 'Signed ephemeral PoHI token issued.';

      this._els.widget.className = 'fc-widget state-human';
      this._els.iconBox.innerHTML = CHECK_ICON_SVG;
      this._els.title.textContent = 'Verified human';
      this._els.sub.textContent = 'Protected by SIGNUM PoHI';

      this._emit('signum:verified', {
        token: this._token,
        tokenExpiresAt: this._tokenExpiresAt,
        verdict: 'HUMAN',
        overallScore: res.overallScore,
        result: res
      });

      this._closeTimer = setTimeout(() => this.close(), 1100);
    } else if (kind === 'retry') {
      this._token = '';
      this._tokenExpiresAt = 0;
      this._syncFormValue();

      this._els.overlayTitle.textContent = 'Please try once more';
      this._els.overlaySub.textContent = 'Draw naturally across all 4 dots and follow the shifted dot.';

      this._els.widget.className = 'fc-widget state-retry';
      this._els.iconBox.innerHTML = RETRY_ICON_SVG;
      this._els.title.textContent = 'Inconclusive — try again';
      this._els.sub.textContent = 'Click to retry the quick check';

      this._emit('signum:retry', {
        verdict: 'RETRY',
        overallScore: res.overallScore,
        result: res
      });

      this._closeTimer = setTimeout(() => this.close(), 1500);
    } else {
      this._token = '';
      this._tokenExpiresAt = 0;
      this._syncFormValue();

      this._els.overlayTitle.textContent = 'Automated activity blocked';
      this._els.overlaySub.textContent = res.error || 'Non-biological motor signature detected.';

      this._els.widget.className = 'fc-widget state-bot';
      this._els.iconBox.innerHTML = CROSS_ICON_SVG;
      this._els.title.textContent = 'Verification blocked';
      this._els.sub.textContent = 'Click to try again';

      this._emit('signum:blocked', {
        verdict: 'BOT',
        overallScore: res.overallScore,
        error: res.error || null,
        result: res
      });

      this._closeTimer = setTimeout(() => this.close(), 1600);
    }

    if (this._pendingResolve) {
      const resolve = this._pendingResolve;
      this._pendingResolve = null;
      resolve(res);
    }
  }

  _updateStepUI(step) {
    if (step === 1) {
      this._els.stepBadge.textContent = 'Step 1 of 2';
      this._els.stepBadge.className = 'sg-badge';
      this._els.prompt.innerHTML = 'Connect all <strong>4 dots</strong> in one smooth stroke, starting from any dot.';
      this._els.pill.textContent = 'Step 1 — Draw naturally';
      this._els.pill.className = 'arena-pill';
    } else if (step === 2) {
      this._els.stepBadge.textContent = 'Step 2 of 2';
      this._els.stepBadge.className = 'sg-badge notice';
      this._els.prompt.innerHTML = 'Repeat the path through all <strong>4 dots</strong>. Stay ready if a dot moves!';
      this._els.pill.textContent = 'Step 2 — Repeat naturally';
      this._els.pill.className = 'arena-pill';
    } else {
      this._els.stepBadge.textContent = 'Done';
      this._els.stepBadge.className = 'sg-badge positive';
      this._els.pill.textContent = 'Analyzing...';
      this._els.pill.className = 'arena-pill';
    }
  }

  _syncFormValue() {
    if (this._internals && typeof this._internals.setFormValue === 'function') {
      this._internals.setFormValue(this._token || null);
      return;
    }
    // Fallback for environments without ElementInternals form association
    if (!this._fallbackInput) {
      this._fallbackInput = document.createElement('input');
      this._fallbackInput.type = 'hidden';
      this.appendChild(this._fallbackInput);
    }
    this._fallbackInput.name = this.fieldName;
    this._fallbackInput.value = this._token;
  }

  _scheduleExpiry() {
    clearTimeout(this._expiryTimer);
    if (!this._tokenExpiresAt) return;
    const msLeft = Math.max(0, this._tokenExpiresAt - Date.now());
    this._expiryTimer = setTimeout(() => {
      this._token = '';
      this._tokenExpiresAt = 0;
      this._syncFormValue();
      this._els.widget.className = 'fc-widget state-retry';
      this._els.iconBox.innerHTML = RETRY_ICON_SVG;
      this._els.title.textContent = 'Verification expired';
      this._els.sub.textContent = 'Click to verify again';
      this._emit('signum:reset', { expired: true });
    }, msLeft);
  }

  _emit(eventName, detail) {
    this.dispatchEvent(new CustomEvent(eventName, {
      detail,
      bubbles: true,
      composed: true
    }));
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('signum-verify')) {
  customElements.define('signum-verify', SignumVerifyElement);
}

/**
 * Programmatic helper for React / Vue / vanilla JS mounts:
 *   const widget = mountSignum('#captcha-slot', { theme: 'light', onVerified: ({ token }) => ... });
 */
export function mountSignum(target, options = {}) {
  const container = typeof target === 'string' ? document.querySelector(target) : target;
  if (!container) throw new Error('SIGNUM mount target not found');

  const el = document.createElement('signum-verify');
  if (options.apiBase) el.setAttribute('api-base', options.apiBase);
  if (options.name) el.setAttribute('name', options.name);
  if (options.theme) el.setAttribute('theme', options.theme);
  if (options.label) el.setAttribute('label', options.label);

  if (typeof options.onVerified === 'function') {
    el.addEventListener('signum:verified', (e) => options.onVerified(e.detail));
  }
  if (typeof options.onBlocked === 'function') {
    el.addEventListener('signum:blocked', (e) => options.onBlocked(e.detail));
  }
  if (typeof options.onRetry === 'function') {
    el.addEventListener('signum:retry', (e) => options.onRetry(e.detail));
  }
  if (typeof options.onError === 'function') {
    el.addEventListener('signum:error', (e) => options.onError(e.detail));
  }

  container.appendChild(el);
  return el;
}
