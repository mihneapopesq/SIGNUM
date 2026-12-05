// Main client orchestrator for SIGNUM 2080.
// Bridges P2's canvas-arena.js, P3's bot-attacker.js, and P1's biometrics-engine.js
// via Cloudflare Edge (/api/challenge, /api/verify, /api/verify-token) with offline fallback.

import {
  initArena,
  resetArena,
  getNodes,
  previewPerturbation,
  setXRay,
  playSyntheticStroke
} from './canvas-arena.js';
import { generateBotPass } from './bot-attacker.js';

const AUDIT_STORAGE_KEY = 'signum_2080_audit_log_v1';

const appState = {
  challenge: null,
  challengeConsumed: false,
  offlineMode: false,
  runningBotLevel: null,
  lastSession: null,
  lastResult: null,
  xrayMode: 'velocity'
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function createLocalFallbackChallenge() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const seed = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return {
    challengeId: `ch_local_${seed.slice(0, 8)}`,
    seed,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 300000,
    challengeToken: null,
    perturbationConfig: { minPx: 26, maxPx: 42, trigMinPx: 75, trigMaxPx: 115 }
  };
}

function setEdgeIndicator(isOffline, colo = '') {
  appState.offlineMode = isOffline;
  const pill = document.getElementById('edgeStatusLight');
  const text = document.getElementById('edgeStatusText');
  if (isOffline) {
    pill.className = 'sp-status-light notice';
    text.textContent = 'Mod Demo Offline';
  } else {
    pill.className = 'sp-status-light positive';
    text.textContent = colo ? `Cloudflare Edge (${colo})` : 'Cloudflare Edge';
  }
}

async function fetchChallenge() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch('/api/challenge', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    appState.challengeConsumed = false;
    setEdgeIndicator(false, data.edgeRegion);
    return data;
  } catch {
    appState.challengeConsumed = false;
    setEdgeIndicator(true);
    return createLocalFallbackChallenge();
  }
}

// Adapts P2's canvas-arena telemetry structure to P1's CONTRACT.md payload.
function adaptTelemetryForP1(telemetry) {
  const p = telemetry.perturbation;
  const isSynth = Boolean(telemetry.meta?.synthetic || appState.runningBotLevel);
  return {
    sessionHash: appState.challenge?.challengeId || telemetry.seed || `sess_${Date.now()}`,
    challengeId: appState.challenge?.challengeId || null,
    challengeToken: appState.challenge?.challengeToken || null,
    source: isSynth ? `bot_level_${appState.runningBotLevel || 'synth'}` : 'human',
    botLevel: isSynth ? (appState.runningBotLevel || 1) : null,
    viewport: telemetry.canvas || { width: 700, height: 390 },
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
}

async function submitForVerification(p1Payload) {
  appState.lastSession = p1Payload;
  appState.challengeConsumed = true;
  let result;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('/api/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p1Payload),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    result = await res.json();
    if (!res.ok) {
      result = {
        verdict: 'BOT',
        isHuman: false,
        overallScore: 0,
        error: result.error || `Eroare server (HTTP ${res.status})`,
        metrics: {},
        verifiedBy: 'gateway-rejected'
      };
    } else {
      setEdgeIndicator(false, result.edgeColo);
    }
  } catch {
    setEdgeIndicator(true);
    result = {
      verdict: 'BOT',
      isHuman: false,
      overallScore: 0,
      error: 'Conexiune eșuată la Cloudflare Edge (fail-closed — analiza locală este dezactivată).',
      metrics: {},
      verifiedBy: 'offline-blocked'
    };
  }

  appState.lastResult = result;
  appState.runningBotLevel = null;
  renderVerdictUI(result);
  renderXRayTab(p1Payload, result);
  appendAuditEntry(p1Payload, result);
}

function normalizeVerdict(v) {
  const up = String(v || 'BOT').toUpperCase();
  if (up === 'HUMAN') return 'human';
  if (up === 'RETRY' || up === 'AMBIGUOUS') return 'ambiguous';
  return 'bot';
}

function getFailedReasons(res) {
  const reasons = [];
  const labels = {
    fittsLaw: 'Legea lui Fitts',
    twoThirdsLaw: 'Legea 2/3',
    jerkBio: 'Jerk/Tremor',
    pressureDynamics: 'Presiune',
    perturbationReflex: 'Reflex perturbație',
    invarianceAndPolling: 'Invarianță/Polling'
  };
  Object.entries(res.metrics || {}).forEach(([k, m]) => {
    if (m && m.passed === false) {
      reasons.push(`${labels[k] || k} (${m.raw || m.score})`);
    }
  });
  return reasons;
}

function updateStepUI(step, isBot = false) {
  const stepBadge = document.getElementById('stepBadge');
  const nodesBadge = document.getElementById('nodesBadge');
  const prompt = document.getElementById('verifyPrompt');
  const pill = document.getElementById('arenaPill');
  const total = getNodes()?.nodes?.length || 4;

  nodesBadge.textContent = `${total} noduri`;

  if (step === 1) {
    stepBadge.textContent = 'Pas 1 / 2';
    stepBadge.className = 'sp-badge accent';
    prompt.innerHTML = isBot
      ? 'Se execută atacul botului AI — <strong>Pasul 1</strong>...'
      : `Unește toate cele <strong>${total} noduri</strong> printr-o singură mișcare continuă, începând de pe oricare nod.`;
    pill.textContent = isBot ? 'Bot AI — Pasul 1' : 'Pasul 1 — Calibrare naturală';
    pill.className = 'arena-pill';
  } else if (step === 2) {
    stepBadge.textContent = 'Pas 2 / 2';
    stepBadge.className = 'sp-badge notice';
    prompt.innerHTML = isBot
      ? 'Se execută atacul botului AI — <strong>Pasul 2 (perturbație dinamică)</strong>...'
      : `Repetă unirea celor <strong>${total} noduri</strong> natural. Fii atent la mișcare!`;
    pill.textContent = isBot ? 'Bot AI — Pasul 2' : 'Pasul 2 — Verificare dinamică';
    pill.className = 'arena-pill';
  } else {
    stepBadge.textContent = 'Finalizat';
    stepBadge.className = 'sp-badge positive';
    pill.textContent = 'Analiză finalizată';
    pill.className = 'arena-pill';
  }
}

function renderVerdictUI(res) {
  const banner = document.getElementById('verdictBanner');
  const heading = document.getElementById('verdictHeading');
  const detail = document.getElementById('verdictDetail');
  const tokenStrip = document.getElementById('tokenStrip');
  const vNorm = normalizeVerdict(res.verdict);
  const failed = getFailedReasons(res);

  banner.className = `verdict-banner visible ${vNorm}`;

  if (vNorm === 'human') {
    heading.textContent = `✓ Uman verificat (Scor PoHI: ${res.overallScore}/100)`;
    detail.textContent = `Semnătură motorie autentică • ${res.sensorMode || 'sensor'} • ${res.verifiedBy === 'local-offline-fallback' ? 'Mod Demo Offline' : 'Semnat HMAC-SHA256 pe Cloudflare Edge'}.`;
    tokenStrip.style.display = 'block';
    tokenStrip.textContent = res.token;
    document.getElementById('tokenVerifyInput').value = res.token || '';
  } else if (vNorm === 'ambiguous') {
    heading.textContent = `⚠ Rezultat ambiguu — Reîncearcă (Scor PoHI: ${res.overallScore}/100)`;
    detail.textContent = failed.length
      ? `Semnal neconcludent la: ${failed.slice(0, 2).join(' • ')}. Repetă verificarea natural.`
      : 'Mișcarea nu a fost suficient de concludentă. Încearcă încă o dată.';
    tokenStrip.style.display = 'none';
  } else {
    heading.textContent = `✕ Activitate sintetică blocată (Scor PoHI: ${res.overallScore}/100)`;
    detail.textContent = failed.length
      ? `Respins la: ${failed.slice(0, 3).join(' • ')}.`
      : (res.error || 'Comportament kinematic nebiologic detectat.');
    tokenStrip.style.display = 'none';
  }
}

// Renders pass 1, pass 2, geometric AI shadow, and perturbation callout in the X-Ray tab.
function renderXRayCanvas(canvas, session, analysis, vizMode = 'velocity') {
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

  if (!session || !session.pass1?.length) {
    ctx.fillStyle = '#909090';
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Finalizează o verificare sau rulează un Bot AI pentru vizualizarea X-Ray.', w / 2, h / 2);
    return;
  }

  const sx = w / (session.viewport?.width || w);
  const sy = h / (session.viewport?.height || h);

  const order = session.visitedOrder?.length ? session.visitedOrder : session.nodes.map((n) => n.id);
  const nodeMap = new Map(session.nodes.map((n) => [n.id, n]));
  ctx.save();
  ctx.setLineDash([6, 6]);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  order.forEach((id, idx) => {
    const n = nodeMap.get(id);
    if (!n) return;
    const nx = n.x * sx;
    const ny = n.y * sy;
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
        const pr = clamp(b.pressure ?? 0.5, 0, 1);
        col = `hsl(${215 + pr * 120}, 85%, 60%)`;
        lw = 1.8 + pr * 4.5;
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

  drawScaled(session.pass1, vizMode === 'overlay' ? 'solid' : vizMode, 'rgba(55, 142, 240, 0.72)');
  drawScaled(session.pass2, vizMode === 'overlay' ? 'solid' : vizMode, analysis?.isHuman ? '#2d9d78' : '#e34850');

  session.nodes.forEach((n) => {
    ctx.fillStyle = '#2c2c2c';
    ctx.strokeStyle = '#6e6e6e';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(n.x * sx, n.y * sy, 8, 0, Math.PI * 2);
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
      const label = `Perturbație: ${reflexRaw}`;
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

// Plots ln(v) against ln(curvature) alongside the -1/3 human reference slope.
function renderPowerLawCanvas(canvas, session, analysis) {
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

  const pts = [];
  [session?.pass1 || [], session?.pass2 || []].forEach((arr) => {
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

function renderXRayTab(session, res) {
  const vNorm = normalizeVerdict(res.verdict);
  document.getElementById('xrayOverallScore').textContent = `${res.overallScore} / 100`;
  document.getElementById('xrayMetaInfo').textContent =
    `Senzor: ${res.sensorMode || 'mouse'} • Sursă: ${session.source} • Verificat: ${res.verifiedBy}`;

  const badge = document.getElementById('xrayVerdictBadge');
  if (vNorm === 'human') {
    badge.className = 'sp-badge positive';
    badge.textContent = 'HUMAN VERIFIED';
  } else if (vNorm === 'ambiguous') {
    badge.className = 'sp-badge notice';
    badge.textContent = 'RETRY (AMBIGUU)';
  } else {
    badge.className = 'sp-badge negative';
    badge.textContent = 'BOT BLOCAT';
  }

  if (res.metrics?.twoThirdsLaw?.raw) {
    document.getElementById('powerLawSummaryBadge').textContent = `Legea 2/3: ${res.metrics.twoThirdsLaw.raw}`;
  }

  Object.entries(res.metrics || {}).forEach(([key, m]) => {
    const row = document.querySelector(`[data-metric="${key}"]`);
    if (!row || !m) return;
    const isInactivePressure = key === 'pressureDynamics' && m.active === false;
    row.querySelector('[data-val]').textContent = m.raw || '--';
    row.querySelector('[data-score]').textContent = isInactivePressure ? 'Fallback (0% pondere)' : `${m.score}/100`;
    const bar = row.querySelector('[data-bar]');
    bar.style.width = isInactivePressure ? '100%' : `${m.score}%`;
    bar.className = 'sp-meter-fill ' + (
      isInactivePressure ? '' : (m.passed ? 'positive' : (m.score >= 45 ? 'notice' : 'negative'))
    );
  });

  const jsonSummary = {
    verdict: res.verdict,
    overallScore: res.overallScore,
    sensorMode: res.sensorMode,
    verifiedBy: res.verifiedBy,
    source: session.source,
    nodeCount: session.nodes.length,
    shiftedNode: session.shiftedNode,
    metrics: res.metrics,
    token: res.token
  };
  document.getElementById('rawJsonOutput').textContent = JSON.stringify(jsonSummary, null, 2);

  renderXRayCanvas(document.getElementById('xrayCanvas'), session, res, appState.xrayMode);
  renderPowerLawCanvas(document.getElementById('powerLawCanvas'), session, res);
}

function loadAuditLog() {
  try {
    return JSON.parse(localStorage.getItem(AUDIT_STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function appendAuditEntry(session, res) {
  const entries = loadAuditLog();
  entries.unshift({
    at: new Date().toLocaleTimeString('ro-RO'),
    source: session.source,
    nodes: session.nodes.length,
    verdict: res.verdict,
    score: res.overallScore,
    twoThirds: res.metrics?.twoThirdsLaw?.raw || '--',
    reflex: res.metrics?.perturbationReflex?.raw || '--',
    mode: res.verifiedBy
  });
  localStorage.setItem(AUDIT_STORAGE_KEY, JSON.stringify(entries.slice(0, 20)));
  renderAuditLog();
}

function renderAuditLog() {
  const container = document.getElementById('auditList');
  const entries = loadAuditLog();
  if (!entries.length) {
    container.innerHTML = '<div style="font-size:12px; color:var(--spectrum-gray-600);">Nicio sesiune înregistrată încă.</div>';
    return;
  }
  container.innerHTML = entries.map((e) => {
    const vNorm = normalizeVerdict(e.verdict);
    const cls = vNorm === 'human' ? 'positive' : (vNorm === 'ambiguous' ? 'notice' : 'negative');
    return `
      <div class="audit-row">
        <span><strong>${e.at}</strong> • ${e.source} (${e.nodes} noduri)</span>
        <span>${e.twoThirds} • ${e.reflex}</span>
        <span class="sp-badge ${cls}">${String(e.verdict).toUpperCase()} (${e.score})</span>
      </div>
    `;
  }).join('');
}

function switchTab(tabName) {
  document.querySelectorAll('.sp-tab').forEach((t) => {
    const active = t.dataset.tab === tabName;
    t.classList.toggle('is-selected', active);
    t.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.sp-tab-panel').forEach((p) => {
    p.classList.toggle('is-active', p.id === `panel-${tabName}`);
  });
  setXRay(tabName === 'xray');
  if (tabName === 'xray' && appState.lastSession && appState.lastResult) {
    requestAnimationFrame(() => {
      renderXRayCanvas(document.getElementById('xrayCanvas'), appState.lastSession, appState.lastResult, appState.xrayMode);
      renderPowerLawCanvas(document.getElementById('powerLawCanvas'), appState.lastSession, appState.lastResult);
    });
  }
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
}

function buildArenaConfig(challenge) {
  return {
    seed: challenge.seed,
    nodes: challenge.nodes?.length === 4 ? challenge.nodes.map((n) => ({ x: n.x ?? n.rx, y: n.y ?? n.ry })) : undefined,
    perturbationConfig: challenge.perturbationConfig,
    hud: true
  };
}

async function ensureFreshChallenge(forceNew = false) {
  const ch = appState.challenge;
  const expired = Boolean(ch?.expiresAt && Date.now() >= ch.expiresAt - 5000);
  const needsNew = forceNew || !ch || !ch.challengeToken || appState.challengeConsumed || expired;
  if (needsNew) {
    appState.challenge = await fetchChallenge();
    resetArena(buildArenaConfig(appState.challenge));
  } else {
    resetArena();
  }
}

async function startFreshChallenge() {
  document.getElementById('verdictBanner').className = 'verdict-banner';
  appState.runningBotLevel = null;
  await ensureFreshChallenge(true);
  updateStepUI(1, false);
}

async function runBotSimulation(level) {
  document.getElementById('verdictBanner').className = 'verdict-banner';
  appState.runningBotLevel = level;
  await ensureFreshChallenge(false);
  updateStepUI(1, true);

  const info = getNodes();
  const nodes = info.nodes;
  // Interior node (index 2 = 3rd visited node) shifts perpendicular to the approach from node 1.
  const pertIdx = nodes.length >= 4 ? 2 : nodes.length - 1;
  const pertPreview = previewPerturbation(pertIdx, nodes[pertIdx - 1]);

  const pass1Pts = generateBotPass(level, nodes, 1, null, 1000);
  await playSyntheticStroke(pass1Pts, { speed: 1.25 });

  await new Promise((r) => setTimeout(r, 260));
  updateStepUI(2, true);

  const pass2Pts = generateBotPass(level, nodes, 2, pertPreview, 2500);
  await playSyntheticStroke(pass2Pts, { speed: 1.25 });
}

async function init() {
  appState.challenge = await fetchChallenge();

  initArena(document.getElementById('arenaCanvas'), buildArenaConfig(appState.challenge), {
    onStateChange: ({ step }) => {
      updateStepUI(step, Boolean(appState.runningBotLevel));
    },
    onPerturbation: () => {
      const pill = document.getElementById('arenaPill');
      pill.textContent = '⚡ Perturbație dinamică — măsurare reflex...';
      pill.className = 'arena-pill notice';
    },
    onComplete: (p2Telemetry) => {
      const p1Payload = adaptTelemetryForP1(p2Telemetry);
      submitForVerification(p1Payload);
    }
  });

  updateStepUI(1, false);
  renderAuditLog();

  document.querySelectorAll('.sp-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btnOpenXrayFromVerdict').addEventListener('click', () => switchTab('xray'));
  document.getElementById('btnRetryFromVerdict').addEventListener('click', async () => {
    document.getElementById('verdictBanner').className = 'verdict-banner';
    appState.runningBotLevel = null;
    await ensureFreshChallenge(false);
    updateStepUI(1, false);
  });
  document.getElementById('btnReset').addEventListener('click', async () => {
    document.getElementById('verdictBanner').className = 'verdict-banner';
    appState.runningBotLevel = null;
    await ensureFreshChallenge(false);
    updateStepUI(1, false);
  });
  document.getElementById('btnNewChallenge').addEventListener('click', startFreshChallenge);

  document.getElementById('btnSimulateBot').addEventListener('click', () => {
    const level = Number(document.getElementById('botLevelSelect').value) || 1;
    runBotSimulation(level);
  });

  document.querySelectorAll('[data-xray-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.xrayMode = btn.dataset.xrayMode;
      document.querySelectorAll('[data-xray-mode]').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      if (appState.lastSession && appState.lastResult) {
        renderXRayCanvas(document.getElementById('xrayCanvas'), appState.lastSession, appState.lastResult, appState.xrayMode);
      }
    });
  });

  document.getElementById('btnCopyJson').addEventListener('click', () => {
    navigator.clipboard?.writeText(document.getElementById('rawJsonOutput').textContent);
    showToast('JSON copiat în clipboard.');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    if (!appState.lastSession) {
      showToast('Nu există o sesiune completă de exportat.');
      return;
    }
    const blob = new Blob([JSON.stringify({ session: appState.lastSession, result: appState.lastResult }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `signum_${appState.lastSession.source}_${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('btnVerifyToken').addEventListener('click', async () => {
    const token = document.getElementById('tokenVerifyInput').value.trim();
    const badge = document.getElementById('hmacCheckBadge');
    const out = document.getElementById('tokenVerifyResult');
    if (!token) {
      out.textContent = 'Introdu un token pohi_2080_... pentru verificare.';
      return;
    }
    try {
      const res = await fetch('/api/verify-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      });
      const data = await res.json();
      badge.className = 'sp-badge ' + (data.valid ? 'positive' : 'negative');
      badge.textContent = data.valid ? 'SEMNĂTURĂ VALIDĂ' : 'RESPINS';
      out.textContent = data.reason + (data.claims ? ` (scor: ${data.claims.score}, mod: ${data.claims.mode || 'ok'})` : '');
    } catch {
      badge.className = 'sp-badge notice';
      badge.textContent = 'OFFLINE';
      out.textContent = 'Verificarea HMAC-SHA256 necesită conexiune la Cloudflare Edge (/api/verify-token).';
    }
  });

  document.getElementById('btnClearAudit').addEventListener('click', () => {
    localStorage.removeItem(AUDIT_STORAGE_KEY);
    renderAuditLog();
  });

  window.Signum = {
    verifyIntent: () => new Promise((resolve) => {
      appState.lastResult = null;
      switchTab('verify');
      startFreshChallenge();
      const poll = setInterval(() => {
        if (appState.lastResult) {
          clearInterval(poll);
          resolve(appState.lastResult);
        }
      }, 250);
    })
  };
}

init();
