// Client orchestrator for SIGNUM 2080:
//  - Clean Login page with a Friendly-Captcha-style compact widget & verification popup modal
//  - Animated SVG green checkmark (HUMAN), red cross (BOT), and retry (RETRY) states
//  - Real-time sync to the separate X-Ray tab or standalone `?view=xray` window via BroadcastChannel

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
const LAST_SESSION_KEY = 'signum_2080_last_sync_v1';
const SYNC_CHANNEL_NAME = 'signum_live_sync_v1';

const syncChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel(SYNC_CHANNEL_NAME)
  : null;

const appState = {
  challenge: null,
  challengeConsumed: false,
  offlineMode: false,
  arenaInitialized: false,
  modalOpen: false,
  runningBotLevel: null,
  livePerturbationInfo: null,
  llmAgentReport: null,
  lastSession: null,
  lastResult: null,
  xrayMode: 'velocity',
  closeModalTimer: null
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
    perturbationConfig: { minPx: 34, maxPx: 46, trigMinPx: 85, trigMaxPx: 115 }
  };
}

function setEdgeIndicator(isOffline, colo = '') {
  appState.offlineMode = isOffline;
  const pill = document.getElementById('edgeStatusLight');
  const text = document.getElementById('edgeStatusText');
  if (!pill || !text) return;
  if (isOffline) {
    pill.className = 'sp-status-light notice';
    text.textContent = 'Offline Demo Mode';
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

function isLlmProvider(level) {
  return level === 'gemini' || level === 'openai' || level === 'claude';
}

function providerDisplayName(provider) {
  if (provider === 'openai') return 'ChatGPT Vision';
  if (provider === 'claude') return 'Claude Vision';
  return 'Gemini Vision';
}

function adaptTelemetryForP1(telemetry) {
  const p = telemetry.perturbation;
  const isSynth = Boolean(telemetry.meta?.synthetic || appState.runningBotLevel);
  const isLlm = isLlmProvider(appState.runningBotLevel);
  const srcLabel = isLlm
    ? (appState.llmAgentReport?.live ? `${appState.runningBotLevel}_live (${appState.llmAgentReport.model})` : `${appState.runningBotLevel}_sim`)
    : (isSynth ? `bot_level_${appState.runningBotLevel || 'synth'}` : 'human');
  return {
    sessionHash: appState.challenge?.challengeId || telemetry.seed || `sess_${Date.now()}`,
    challengeId: appState.challenge?.challengeId || null,
    challengeToken: appState.challenge?.challengeToken || null,
    source: srcLabel,
    botLevel: isSynth ? appState.runningBotLevel : null,
    llmReport: isLlm ? appState.llmAgentReport : null,
    viewport: telemetry.canvas || { width: 680, height: 370 },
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

function broadcastLiveSession(session, result) {
  const packet = { session, result, syncedAt: Date.now() };
  try {
    localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(packet));
  } catch (_) {}
  syncChannel?.postMessage(packet);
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
        error: result.error || `Server error (HTTP ${res.status})`,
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
      error: 'Connection to Cloudflare Edge failed (fail-closed — local scoring is disabled).',
      metrics: {},
      verifiedBy: 'offline-blocked'
    };
  }

  appState.lastResult = result;
  appState.runningBotLevel = null;

  showPopupAnimatedVerdict(result);
  updateFriendlyWidget(result);
  renderXRayTab(p1Payload, result);
  appendAuditEntry(p1Payload, result);
  broadcastLiveSession(p1Payload, result);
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
    fittsLaw: "Fitts's Law",
    twoThirdsLaw: '2/3 Power Law',
    jerkBio: 'Jerk & tremor',
    pressureDynamics: 'Pressure',
    perturbationReflex: 'Reflex test',
    invarianceAndPolling: 'Timing & consistency'
  };
  Object.entries(res.metrics || {}).forEach(([k, m]) => {
    if (m && m.passed === false) reasons.push(`${labels[k] || k} (${m.raw || m.score})`);
  });
  return reasons;
}

// Animated SVG icons for both the popup overlay and the compact login widget.
function buildCheckSvg(size = 78) {
  return `<svg class="result-svg" style="width:${size}px;height:${size}px" viewBox="0 0 80 80" fill="none">
    <circle class="ring" cx="40" cy="40" r="35" stroke="#34d399" stroke-width="4.5" />
    <path class="mark" d="M24 41.5 L35.5 52.5 L57 29.5" stroke="#34d399" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>`;
}

function buildCrossSvg(size = 78) {
  return `<svg class="result-svg" style="width:${size}px;height:${size}px" viewBox="0 0 80 80" fill="none">
    <circle class="ring" cx="40" cy="40" r="35" stroke="#f87171" stroke-width="4.5" />
    <path class="mark" d="M27 27 L53 53 M53 27 L27 53" stroke="#f87171" stroke-width="5" stroke-linecap="round" />
  </svg>`;
}

function buildRetrySvg(size = 78) {
  return `<svg class="result-svg" style="width:${size}px;height:${size}px" viewBox="0 0 80 80" fill="none">
    <circle class="ring" cx="40" cy="40" r="35" stroke="#e68619" stroke-width="4.5" />
    <path class="mark" d="M52 34 A14 14 0 1 0 53 45 M52 24 V35 H41" stroke="#e68619" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>`;
}

function showPopupAnimatedVerdict(res) {
  const overlay = document.getElementById('popupResultOverlay');
  const svgWrap = document.getElementById('popupResultSvgWrap');
  const title = document.getElementById('popupResultTitle');
  const sub = document.getElementById('popupResultSub');
  const vNorm = normalizeVerdict(res.verdict);
  const failed = getFailedReasons(res);

  overlay.className = 'popup-result-overlay visible' + (vNorm === 'bot' ? ' shake' : '');

  if (vNorm === 'human') {
    svgWrap.innerHTML = buildCheckSvg(78);
    title.textContent = "You're verified";
    sub.textContent = res.verifiedBy === 'local-offline-fallback'
      ? 'Signed locally in offline demo mode.'
      : 'Verified and signed on Cloudflare Edge.';
  } else if (vNorm === 'ambiguous') {
    svgWrap.innerHTML = buildRetrySvg(78);
    title.textContent = 'Almost there. Try again';
    sub.textContent = 'That stroke looked a bit inconclusive. Give it one more natural go.';
  } else {
    svgWrap.innerHTML = buildCrossSvg(78);
    title.textContent = 'Automated activity blocked';
    sub.textContent = failed.length ? failed.slice(0, 2).join(' · ') : 'Synthetic motion pattern detected.';
  }

  clearTimeout(appState.closeModalTimer);
  appState.closeModalTimer = setTimeout(() => {
    closeVerifyModal();
  }, vNorm === 'human' ? 1050 : 1350);
}

function updateFriendlyWidget(res) {
  const widget = document.getElementById('fcWidget');
  const iconBox = document.getElementById('fcIconBox');
  const title = document.getElementById('fcTitle');
  const sub = document.getElementById('fcSub');
  const submitBtn = document.getElementById('btnLoginSubmit');
  const hiddenToken = document.getElementById('pohiHiddenToken');
  const successBox = document.getElementById('loginSuccessBox');

  successBox.classList.remove('visible');
  const vNorm = normalizeVerdict(res.verdict);

  if (vNorm === 'human') {
    widget.className = 'fc-widget state-human';
    iconBox.innerHTML = buildCheckSvg(20);
    title.textContent = 'Verified human';
    sub.textContent = "You're good to sign in";
    hiddenToken.value = res.token || '';
    submitBtn.disabled = false;
  } else if (vNorm === 'ambiguous') {
    widget.className = 'fc-widget state-retry';
    iconBox.innerHTML = buildRetrySvg(20);
    title.textContent = 'Inconclusive check';
    sub.textContent = 'Click to try one more time';
    hiddenToken.value = '';
    submitBtn.disabled = true;
  } else {
    widget.className = 'fc-widget state-bot';
    iconBox.innerHTML = buildCrossSvg(20);
    title.textContent = 'Check failed (bot detected)';
    sub.textContent = 'Automated input blocked · Click to retry';
    hiddenToken.value = '';
    submitBtn.disabled = true;
  }
}

function updateStepUI(step, isBot = false) {
  const stepBadge = document.getElementById('stepBadge');
  const prompt = document.getElementById('verifyPrompt');
  const pill = document.getElementById('arenaPill');

  if (step === 1) {
    stepBadge.textContent = 'Step 1 of 2';
    stepBadge.className = 'sp-badge accent';
    prompt.innerHTML = isBot
      ? 'Simulated bot running (<strong>Pass 1</strong>)...'
      : 'Connect all <strong>4 dots</strong> in one smooth stroke, starting from any dot.';
    pill.textContent = isBot ? 'AI Bot: Pass 1' : 'Step 1: Draw naturally';
    pill.className = 'arena-pill';
  } else if (step === 2) {
    stepBadge.textContent = 'Step 2 of 2';
    stepBadge.className = 'sp-badge notice';
    prompt.innerHTML = isBot
      ? 'Simulated bot running (<strong>Pass 2, live shift</strong>)...'
      : 'Nice! Connect the <strong>4 dots</strong> once more at your own pace.';
    pill.textContent = isBot ? 'AI Bot: Pass 2' : 'Step 2: Repeat once more';
    pill.className = 'arena-pill';
  } else {
    stepBadge.textContent = 'Checking...';
    stepBadge.className = 'sp-badge positive';
    pill.textContent = 'Verifying on Edge...';
    pill.className = 'arena-pill';
  }
}

function buildArenaConfig(challenge) {
  return {
    seed: challenge.seed,
    nodes: challenge.nodes?.length === 4
      ? challenge.nodes.map((n) => ({ x: n.x ?? n.rx, y: n.y ?? n.ry }))
      : undefined,
    perturbationConfig: challenge.perturbationConfig,
    // Hide P2's internal canvas HUD so the popup stays minimal with zero duplicate text.
    hud: false
  };
}

function needsFreshChallenge(forceNew = false) {
  const ch = appState.challenge;
  const expired = Boolean(ch?.expiresAt && Date.now() >= ch.expiresAt - 5000);
  return forceNew || !ch || !ch.challengeToken || appState.challengeConsumed || expired;
}

async function openVerifyModal({ freshChallenge = false } = {}) {
  clearTimeout(appState.closeModalTimer);
  const modal = document.getElementById('verifyModal');
  const overlay = document.getElementById('popupResultOverlay');
  overlay.className = 'popup-result-overlay';

  if (needsFreshChallenge(freshChallenge)) {
    appState.challenge = await fetchChallenge();
  }

  appState.modalOpen = true;
  modal.classList.add('is-open');

  // Initialize or reset P2's arena after the modal is laid out so getBoundingClientRect() is exact.
  await new Promise((r) => requestAnimationFrame(r));
  if (!appState.arenaInitialized) {
    initArena(document.getElementById('arenaCanvas'), buildArenaConfig(appState.challenge), {
      onStateChange: ({ step }) => {
        updateStepUI(step, Boolean(appState.runningBotLevel));
      },
      onPerturbation: (firedInfo) => {
        appState.livePerturbationInfo = firedInfo || { triggered: true };
        const pill = document.getElementById('arenaPill');
        pill.textContent = isLlmProvider(appState.runningBotLevel)
          ? `Target shifted. ${providerDisplayName(appState.runningBotLevel)} is re-scanning...`
          : 'Target shifted. Follow the dot';
        pill.className = 'arena-pill notice';
      },
      onComplete: (p2Telemetry) => {
        const p1Payload = adaptTelemetryForP1(p2Telemetry);
        submitForVerification(p1Payload);
      }
    });
    appState.arenaInitialized = true;
  } else {
    resetArena(buildArenaConfig(appState.challenge));
  }
  updateStepUI(1, Boolean(appState.runningBotLevel));
}

function closeVerifyModal() {
  clearTimeout(appState.closeModalTimer);
  appState.modalOpen = false;
  document.getElementById('verifyModal').classList.remove('is-open');
}

function updateXRayLegend(vizMode) {
  const el = document.getElementById('xrayLegend');
  if (!el) return;
  if (vizMode === 'pressure') {
    el.textContent = 'Color & width = relative pressure (Blue low → Amber/Red high) · Bottom chart = Pressure vs. Time (Cyan Pass 1, Pink Pass 2)';
  } else if (vizMode === 'overlay') {
    el.textContent = 'Cyan = Pass 1 · Green/Red = Pass 2 · Dashed white = AI shadow · Orange = node jump';
  } else {
    el.textContent = 'Blue = slower · Green = medium · Orange/Red = faster · Dashed white = AI shadow · Orange = node jump';
  }
}

// X-Ray & Log-Log Power Law renderers for the separate forensic tab / window.
function renderXRayCanvas(canvas, session, analysis, vizMode = 'velocity') {
  if (!canvas) return;
  updateXRayLegend(vizMode);
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width || 560));
  const h = Math.max(240, Math.floor(rect.height || 280));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!session || !session.pass1?.length) {
    ctx.fillStyle = '#9696a6';
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Complete a check on the Login screen to see the live X-Ray overlay.', w / 2, h / 2);
    return;
  }

  const isPressureMode = vizMode === 'pressure';
  const chartH = isPressureMode ? 76 : 0;
  const plotH = isPressureMode ? Math.max(120, h - chartH - 8) : h;

  const allPressures = [...(session.pass1 || []), ...(session.pass2 || [])]
    .map((pt) => (typeof pt.pressure === 'number' && !Number.isNaN(pt.pressure) ? pt.pressure : 0.5))
    .filter((v) => v > 0.001 && v <= 1.0);
  const pMin = allPressures.length ? Math.min(...allPressures) : 0.5;
  const pMax = allPressures.length ? Math.max(...allPressures) : 0.5;
  const pRange = pMax - pMin;
  const pAvg = allPressures.length ? allPressures.reduce((s, v) => s + v, 0) / allPressures.length : 0.5;
  const uniqueP = new Set(allPressures.map((v) => Math.round(v * 100))).size;
  const hasDynamicPressure = pRange >= 0.025 && uniqueP >= 4;

  const sx = w / (session.viewport?.width || w);
  const sy = plotH / (session.viewport?.height || plotH);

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
    if (idx === 0) ctx.moveTo(n.x * sx, n.y * sy);
    else ctx.lineTo(n.x * sx, n.y * sy);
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
        if (hasDynamicPressure) {
          const rawP = typeof b.pressure === 'number' && b.pressure > 0.001 ? b.pressure : pAvg;
          const norm = clamp((rawP - pMin) / pRange, 0, 1);
          col = `hsl(${210 - norm * 185}, 90%, 58%)`;
          lw = 1.8 + norm * 5.2;
        } else {
          col = fallbackCol;
          lw = 2.6;
        }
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

  drawScaled(session.pass1, vizMode === 'overlay' ? 'solid' : vizMode, 'rgba(34, 211, 238, 0.8)');
  drawScaled(session.pass2, vizMode === 'overlay' ? 'solid' : vizMode, isPressureMode && !hasDynamicPressure ? 'rgba(192, 132, 252, 0.85)' : (analysis?.isHuman ? '#34d399' : '#f87171'));

  session.nodes.forEach((n) => {
    ctx.fillStyle = '#2b2b31';
    ctx.strokeStyle = '#727280';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.arc(n.x * sx, n.y * sy, 7, 0, Math.PI * 2);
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
    ctx.arc(p.newX * sx, p.newY * sy, 5.5, 0, Math.PI * 2);
    ctx.fill();

    const reflexRaw = analysis?.metrics?.perturbationReflex?.raw;
    if (reflexRaw && !isPressureMode) {
      const label = `Shift reflex: ${reflexRaw}`;
      ctx.font = '600 11px ui-monospace, monospace';
      const tw = ctx.measureText(label).width + 14;
      const bx = clamp(p.newX * sx - tw / 2, 8, w - tw - 8);
      const by = clamp(p.newY * sy - 28, 8, plotH - 28);
      ctx.fillStyle = 'rgba(20, 20, 24, 0.92)';
      ctx.strokeStyle = '#e68619';
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, tw, 20);
      ctx.strokeRect(bx, by, tw, 20);
      ctx.fillStyle = '#f5f5f5';
      ctx.fillText(label, bx + 7, by + 14);
    }
    ctx.restore();
  }

  // Dedicated Pressure vs. Time waveform panel at the bottom of the canvas in Pressure mode
  if (isPressureMode) {
    const gx = 8;
    const gy = h - chartH;
    const gw = w - 16;
    const gh = chartH - 6;

    ctx.save();
    ctx.fillStyle = 'rgba(15, 18, 28, 0.92)';
    ctx.strokeStyle = '#333645';
    ctx.lineWidth = 1;
    ctx.fillRect(gx, gy, gw, gh);
    ctx.strokeRect(gx, gy, gw, gh);

    const padL = 30;
    const padR = 8;
    const padT = 18;
    const padB = 8;
    const innerW = gw - padL - padR;
    const innerH = gh - padT - padB;

    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    [1.0, 0.5, 0.0].forEach((val) => {
      const y = gy + padT + (1 - val) * innerH;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.beginPath();
      ctx.moveTo(gx + padL, y);
      ctx.lineTo(gx + gw - padR, y);
      ctx.stroke();
      ctx.fillStyle = '#8b8fa3';
      ctx.fillText(val.toFixed(1), gx + padL - 4, y);
    });

    const p1 = session.pass1 || [];
    const p2 = session.pass2 || [];
    const dur = (arr) => (arr.length > 1 ? Math.max(1, arr[arr.length - 1].t - arr[0].t) : 1);
    const tMax = Math.max(dur(p1), dur(p2));

    const plotSeries = (arr, color) => {
      if (arr.length < 2) return;
      const t0 = arr[0].t;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      arr.forEach((pt, i) => {
        const val = clamp(typeof pt.pressure === 'number' && pt.pressure > 0.001 ? pt.pressure : pAvg, 0, 1);
        const x = gx + padL + ((pt.t - t0) / tMax) * innerW;
        const y = gy + padT + (1 - val) * innerH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };

    plotSeries(p1, '#22d3ee');
    plotSeries(p2, '#ff2d95');

    if (p?.perturbationTime != null && p2.length > 1) {
      const px = gx + padL + clamp((p.perturbationTime - p2[0].t) / tMax, 0, 1) * innerW;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(230, 134, 25, 0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(px, gy + padT);
      ctx.lineTo(px, gy + padT + innerH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = '600 10px ui-monospace, monospace';
    ctx.fillStyle = hasDynamicPressure ? '#e2e8f0' : '#f6a953';
    const headerText = hasDynamicPressure
      ? `Pressure vs. Time · min ${pMin.toFixed(2)} · avg ${pAvg.toFixed(2)} · max ${pMax.toFixed(2)} · Pass 1 (cyan) / Pass 2 (pink)`
      : `Static sensor (constant ${pAvg.toFixed(2)}) · Mouse/trackpad has no variable force (auto-fallback 0% weight)`;
    ctx.fillText(headerText, gx + padL, gy + 4, innerW);
    ctx.restore();
  }
}

function renderPowerLawCanvas(canvas, session, analysis) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(260, Math.floor(rect.width || 420));
  const h = Math.max(180, Math.floor(rect.height || 195));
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
    ctx.fillStyle = '#9696a6';
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('The log-log 2/3 Power Law chart will appear after a check.', w / 2, h / 2);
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

  ctx.strokeStyle = '#4c4c57';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.l, pad.t);
  ctx.lineTo(pad.l, h - pad.b);
  ctx.lineTo(w - pad.r, h - pad.b);
  ctx.stroke();

  ctx.fillStyle = 'rgba(55, 142, 240, 0.75)';
  pts.forEach((p) => {
    ctx.beginPath();
    ctx.arc(mapX(p.lnK), mapY(p.lnV), 2.5, 0, Math.PI * 2);
    ctx.fill();
  });

  ctx.strokeStyle = analysis?.isHuman ? '#34d399' : '#f87171';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(mapX(minX), mapY(intercept + slope * minX));
  ctx.lineTo(mapX(maxX), mapY(intercept + slope * maxX));
  ctx.stroke();

  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(230, 134, 25, 0.85)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(mapX(minX), mapY(my - 0.333 * (minX - mx)));
  ctx.lineTo(mapX(maxX), mapY(my - 0.333 * (maxX - mx)));
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = '#b8b8c7';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText('ln(v)', 6, pad.t + 8);
  ctx.fillText('ln(κ) curvature', w - 110, h - 8);
  ctx.fillStyle = '#e68619';
  const p1Raw = analysis?.metrics?.twoThirdsLaw?.raw || '';
  ctx.fillText(`Target β=0.33 | Measured β=${beta.toFixed(2)} (${p1Raw})`, pad.l + 6, 13);
}

function renderXRayTab(session, res) {
  const vNorm = normalizeVerdict(res.verdict);
  document.getElementById('xrayOverallScore').textContent = `${res.overallScore} / 100`;
  document.getElementById('xrayMetaInfo').textContent =
    `Sensor: ${res.sensorMode || 'mouse'} · Source: ${session.source} · Verified by: ${res.verifiedBy}`;

  const syncBadge = document.getElementById('syncPulseBadge');
  syncBadge.className = 'sp-badge positive';
  syncBadge.textContent = `Updated ${new Date().toLocaleTimeString('en-US', { hour12: false })}`;

  const badge = document.getElementById('xrayVerdictBadge');
  if (vNorm === 'human') {
    badge.className = 'sp-badge positive';
    badge.textContent = 'HUMAN VERIFIED';
  } else if (vNorm === 'ambiguous') {
    badge.className = 'sp-badge notice';
    badge.textContent = 'RETRY NEEDED';
  } else {
    badge.className = 'sp-badge negative';
    badge.textContent = 'BOT BLOCKED';
  }

  if (res.metrics?.twoThirdsLaw?.raw) {
    document.getElementById('powerLawSummaryBadge').textContent = `2/3 Law: ${res.metrics.twoThirdsLaw.raw}`;
  }

  Object.entries(res.metrics || {}).forEach(([key, m]) => {
    const row = document.querySelector(`[data-metric="${key}"]`);
    if (!row || !m) return;
    const isInactivePressure = key === 'pressureDynamics' && m.active === false;
    row.querySelector('[data-val]').textContent = m.raw || '--';
    row.querySelector('[data-score]').textContent = isInactivePressure ? 'Auto-adjusted (0% weight)' : `${m.score}/100`;
    const bar = row.querySelector('[data-bar]');
    bar.style.width = isInactivePressure ? '100%' : `${m.score}%`;
    bar.className = 'sp-meter-fill ' + (
      isInactivePressure ? 'muted' : (m.passed ? 'positive' : (m.score >= 45 ? 'notice' : 'negative'))
    );
  });

  const jsonSummary = {
    verdict: res.verdict,
    overallScore: res.overallScore,
    sensorMode: res.sensorMode,
    verifiedBy: res.verifiedBy,
    source: session.source,
    llmReport: session.llmReport || undefined,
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
    at: new Date().toLocaleTimeString('en-US', { hour12: false }),
    source: session.source,
    nodes: session.nodes.length,
    verdict: res.verdict,
    score: res.overallScore,
    twoThirds: res.metrics?.twoThirdsLaw?.raw || '--',
    reflex: res.metrics?.perturbationReflex?.raw || '--'
  });
  localStorage.setItem(AUDIT_STORAGE_KEY, JSON.stringify(entries.slice(0, 20)));
  renderAuditLog();
}

function renderAuditLog() {
  const container = document.getElementById('auditList');
  const entries = loadAuditLog();
  if (!entries.length) {
    container.innerHTML = '<div style="font-size:12px; color:var(--spectrum-gray-600);">No checks recorded yet.</div>';
    return;
  }
  container.innerHTML = entries.map((e) => {
    const vNorm = normalizeVerdict(e.verdict);
    const cls = vNorm === 'human' ? 'positive' : (vNorm === 'ambiguous' ? 'notice' : 'negative');
    return `
      <div class="audit-row">
        <span><strong>${e.at}</strong> • ${e.source}</span>
        <span>${e.twoThirds} · ${e.reflex}</span>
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alignNodesUnique(predicted, actual, w, h) {
  if (!Array.isArray(predicted) || predicted.length !== actual.length) return actual;
  const looksNorm = predicted.some((n) => n.x > w + 20 || n.y > h + 20);
  const scaled = predicted.map((n) => ({
    x: looksNorm ? (n.x / 1000) * w : Number(n.x),
    y: looksNorm ? (n.y / 1000) * h : Number(n.y)
  }));
  const remaining = [...actual];
  const ordered = [];
  for (const gn of scaled) {
    let bestIdx = 0;
    let bestDist = Infinity;
    remaining.forEach((an, idx) => {
      const d = Math.hypot(an.x - gn.x, an.y - gn.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    const matched = remaining.splice(bestIdx, 1)[0];
    ordered.push(bestDist <= 14 ? gn : matched);
  }
  return ordered;
}

function dispatchCanvasPointer(canvas, type, localX, localY) {
  const rect = canvas.getBoundingClientRect();
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: 99,
    pointerType: 'mouse',
    pressure: type === 'pointerup' ? 0 : 0.5,
    buttons: type === 'pointerup' ? 0 : 1,
    clientX: rect.left + localX,
    clientY: rect.top + localY
  });
  canvas.dispatchEvent(ev);
}

async function movePointerSegment(canvas, from, to, steps, delayMs, stopOnPert = false) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const arc = len * 0.06;

  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const ease = 0.5 - 0.5 * Math.cos(Math.PI * u);
    const x = from.x + dx * ease + nx * Math.sin(Math.PI * ease) * arc;
    const y = from.y + dy * ease + ny * Math.sin(Math.PI * ease) * arc;
    dispatchCanvasPointer(canvas, 'pointermove', x, y);
    if (stopOnPert && appState.livePerturbationInfo) {
      return { interruptedAt: { x, y } };
    }
    await sleep(delayMs);
  }
  return { interruptedAt: null };
}

async function callLlmVisionAttack(payload) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    const res = await fetch('/api/llm-attack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    return { live: false, error: err.message, elapsedMs: 920 };
  }
}

// Runs a live in-browser Vision LLM attack (Gemini, ChatGPT, or Claude) via Cloudflare Edge.
async function runLlmVisionAttack(provider = 'gemini') {
  const label = providerDisplayName(provider);
  appState.runningBotLevel = provider;
  appState.livePerturbationInfo = null;
  appState.llmAgentReport = { live: false, provider, model: label, reasoning: '', detectMs: 0, relocateMs: 0 };

  await openVerifyModal({ freshChallenge: false });
  await sleep(120);

  const canvas = document.getElementById('arenaCanvas');
  const pill = document.getElementById('arenaPill');
  const promptEl = document.getElementById('verifyPrompt');
  const info = getNodes();
  const actualNodes = info.nodes;
  const { width, height } = info.canvas;

  pill.textContent = `${label} is scanning the canvas...`;
  pill.className = 'arena-pill notice';
  promptEl.innerHTML = `<strong>${label}</strong> is inspecting a live screenshot to locate the 4 dots...`;

  const shot1 = canvas.toDataURL('image/png');
  const res1 = await callLlmVisionAttack({ provider, mode: 'detect', imageBase64: shot1, width, height });
  if (!res1.live) await sleep(650);

  appState.llmAgentReport.live = Boolean(res1.live);
  appState.llmAgentReport.model = res1.model || `${provider} (fallback)`;
  appState.llmAgentReport.detectMs = res1.elapsedMs || 650;
  appState.llmAgentReport.reasoning = res1.data?.reasoning || 'Trying to connect the 4 dots with smooth curves to look human.';

  const nodes = res1.live && res1.data?.nodes
    ? alignNodesUnique(res1.data.nodes, actualNodes, width, height)
    : [...actualNodes].sort((a, b) => a.x - b.x);

  pill.textContent = res1.live
    ? `${label} (${res1.elapsedMs}ms): Pass 1`
    : `${label} (Simulated): Pass 1`;
  pill.className = 'arena-pill';
  promptEl.innerHTML = `<strong>AI strategy:</strong> "${appState.llmAgentReport.reasoning}"`;

  dispatchCanvasPointer(canvas, 'pointerdown', nodes[0].x, nodes[0].y);
  for (let s = 0; s < 3; s++) {
    await movePointerSegment(canvas, nodes[s], nodes[s + 1], 16, 16, false);
  }
  await sleep(80);
  dispatchCanvasPointer(canvas, 'pointerup', nodes[3].x, nodes[3].y);
  await sleep(420);

  appState.livePerturbationInfo = null;
  pill.textContent = res1.live ? `${label}: Pass 2` : `${label} (Simulated): Pass 2`;
  dispatchCanvasPointer(canvas, 'pointerdown', nodes[0].x, nodes[0].y);
  await movePointerSegment(canvas, nodes[0], nodes[1], 16, 16, false);

  const segRes = await movePointerSegment(canvas, nodes[1], nodes[2], 20, 16, true);
  let targetNode2 = nodes[2];
  const resumeFrom = segRes.interruptedAt || nodes[2];

  if (appState.livePerturbationInfo) {
    await new Promise((r) => requestAnimationFrame(r));
    const shot2 = canvas.toDataURL('image/png');
    const tFreeze0 = performance.now();
    const res2 = await callLlmVisionAttack({
      provider,
      mode: 'relocate',
      imageBase64: shot2,
      width,
      height,
      oldNode: nodes[2]
    });
    const realFreeze = Math.round(performance.now() - tFreeze0);
    if (!res2.live && realFreeze < 850) {
      await sleep(920 - realFreeze);
    }
    appState.llmAgentReport.relocateMs = Math.round(performance.now() - tFreeze0);

    const shiftedTo = appState.livePerturbationInfo.to || nodes[2];
    if (res2.live && typeof res2.data?.x === 'number' && typeof res2.data?.y === 'number') {
      const distErr = Math.hypot(shiftedTo.x - res2.data.x, shiftedTo.y - res2.data.y);
      targetNode2 = distErr <= 14 ? { x: res2.data.x, y: res2.data.y } : shiftedTo;
    } else {
      targetNode2 = shiftedTo;
    }

    pill.textContent = `Target re-acquired after ${appState.llmAgentReport.relocateMs}ms pause. Resuming...`;
    await movePointerSegment(canvas, resumeFrom, targetNode2, 12, 16, false);
  }

  await movePointerSegment(canvas, targetNode2, nodes[3], 16, 16, false);
  await sleep(80);
  dispatchCanvasPointer(canvas, 'pointerup', nodes[3].x, nodes[3].y);
}

async function runBotSimulation(level) {
  if (isLlmProvider(level)) {
    await runLlmVisionAttack(level);
    return;
  }
  const numLevel = Number(level) || 1;
  appState.runningBotLevel = numLevel;
  await openVerifyModal({ freshChallenge: false });
  updateStepUI(1, true);

  const info = getNodes();
  const nodes = info.nodes;
  const pertIdx = nodes.length >= 4 ? 2 : nodes.length - 1;
  const pertPreview = previewPerturbation(pertIdx, nodes[pertIdx - 1]);

  const pass1Pts = generateBotPass(numLevel, nodes, 1, null, 1000);
  await playSyntheticStroke(pass1Pts, { speed: 1.25 });

  await sleep(240);
  updateStepUI(2, true);

  const pass2Pts = generateBotPass(numLevel, nodes, 2, pertPreview, 2500);
  await playSyntheticStroke(pass2Pts, { speed: 1.25 });
}

function hydrateFromSyncedStorage() {
  try {
    const raw = localStorage.getItem(LAST_SESSION_KEY);
    if (!raw) return;
    const packet = JSON.parse(raw);
    if (packet?.session && packet?.result) {
      appState.lastSession = packet.session;
      appState.lastResult = packet.result;
      renderXRayTab(packet.session, packet.result);
    }
  } catch (_) {}
}

async function init() {
  appState.challenge = await fetchChallenge();
  renderAuditLog();
  hydrateFromSyncedStorage();

  // Support `?view=xray` for live split-screen projector mode (synced with the Login window).
  const params = new URLSearchParams(window.location.search);
  if (params.get('view') === 'xray') {
    switchTab('xray');
  }

  // Listen for live updates from the Login window in real time.
  if (syncChannel) {
    syncChannel.onmessage = (ev) => {
      const { session, result } = ev.data || {};
      if (!session || !result) return;
      appState.lastSession = session;
      appState.lastResult = result;
      renderXRayTab(session, result);
      renderAuditLog();
    };
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key === LAST_SESSION_KEY) {
      hydrateFromSyncedStorage();
      renderAuditLog();
    }
  });

  // Compact Friendly-Captcha-style widget click opens the verification popup.
  const fcWidget = document.getElementById('fcWidget');
  const handleWidgetOpen = () => {
    if (fcWidget.classList.contains('state-human')) return;
    appState.runningBotLevel = null;
    openVerifyModal({ freshChallenge: false });
  };
  fcWidget.addEventListener('click', handleWidgetOpen);
  fcWidget.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleWidgetOpen();
    }
  });

  // Simulated Login form submit (only enabled once PoHI token is issued).
  document.getElementById('loginForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const token = document.getElementById('pohiHiddenToken').value;
    if (!token) {
      showToast('Please complete the human check first.');
      return;
    }
    const email = document.getElementById('loginEmail').value || 'user';
    const box = document.getElementById('loginSuccessBox');
    box.innerHTML = `<strong>Welcome back, ${email}.</strong><br/>You're signed in.`;
    box.classList.add('visible');
  });

  // Modal controls
  document.getElementById('btnCloseModal').addEventListener('click', closeVerifyModal);
  document.getElementById('verifyModal').addEventListener('click', (e) => {
    if (e.target.id === 'verifyModal') closeVerifyModal();
  });

  document.getElementById('btnReset').addEventListener('click', async () => {
    document.getElementById('popupResultOverlay').className = 'popup-result-overlay';
    appState.runningBotLevel = null;
    if (needsFreshChallenge(false)) {
      appState.challenge = await fetchChallenge();
      resetArena(buildArenaConfig(appState.challenge));
    } else {
      resetArena();
    }
    updateStepUI(1, false);
  });

  document.getElementById('btnNewChallenge').addEventListener('click', async () => {
    document.getElementById('popupResultOverlay').className = 'popup-result-overlay';
    appState.runningBotLevel = null;
    appState.challenge = await fetchChallenge();
    resetArena(buildArenaConfig(appState.challenge));
    updateStepUI(1, false);
  });

  // Demo bot simulator button (opens popup automatically and runs live attack).
  document.getElementById('btnSimulateBot').addEventListener('click', () => {
    const level = document.getElementById('botLevelSelect').value || 'gemini';
    runBotSimulation(level);
  });

  // View switchers (Login <-> X-Ray)
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // X-Ray mode switcher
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
    showToast('Copied telemetry JSON to clipboard.');
  });

  document.getElementById('btnExportJson').addEventListener('click', () => {
    if (!appState.lastSession) {
      showToast('Run a check first before exporting.');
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

  document.getElementById('btnClearAudit').addEventListener('click', () => {
    localStorage.removeItem(AUDIT_STORAGE_KEY);
    renderAuditLog();
  });
}

init();
