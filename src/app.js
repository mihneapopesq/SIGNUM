// Main client orchestrator for SIGNUM 2080.
// Connects the canvas arena, bot simulator, Edge API (/api/challenge, /api/verify,
// /api/verify-token), offline fallback, X-Ray view, and localStorage audit log.

import { initArena, renderXRay, renderPowerLawChart } from './canvas-arena.js';
import { generateBotSession } from './bot-attacker.js';
import { analyzeSession } from './biometrics-engine.js';

const AUDIT_STORAGE_KEY = 'signum_2080_audit_log_v1';

const appState = {
  challenge: null,
  offlineMode: false,
  arena: null,
  lastSession: null,
  lastResult: null,
  xrayMode: 'velocity'
};

// Local challenge generator used automatically if the Edge API is unreachable.
function createLocalFallbackChallenge() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const seed = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const counts = [5, 5, 6, 4];
  const nodeCount = counts[Math.floor(Math.random() * counts.length)];
  const nodes = [];
  const xStep = 0.74 / Math.max(1, nodeCount - 1);
  const flip = Math.random() > 0.5 ? 1 : -1;

  for (let i = 0; i < nodeCount; i++) {
    const rx = Math.max(0.11, Math.min(0.89, 0.13 + i * xStep + (Math.random() - 0.5) * 0.08));
    const wave = i % 2 === 0 ? flip : -flip;
    const ry = wave > 0 ? 0.56 + Math.random() * 0.24 : 0.20 + Math.random() * 0.23;
    nodes.push({ id: i + 1, label: `N${i + 1}`, rx: Number(rx.toFixed(4)), ry: Number(ry.toFixed(4)) });
  }

  const targetVisitStep = 1 + Math.floor(Math.random() * Math.max(1, nodeCount - 2));
  return {
    challengeId: `ch_local_${seed.slice(0, 8)}`,
    seed,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 300000,
    challengeToken: null,
    nodes,
    perturbationConfig: {
      targetVisitStep,
      triggerRadiusRatio: 0.2,
      shiftRatio: 0.068,
      directionSign: Math.random() > 0.5 ? 1 : -1
    }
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
    setEdgeIndicator(false, data.edgeRegion);
    return data;
  } catch {
    setEdgeIndicator(true);
    return createLocalFallbackChallenge();
  }
}

// Sends raw telemetry to Cloudflare Edge, falling back to local analysis if offline.
async function submitForVerification(sessionPayload) {
  appState.lastSession = sessionPayload;
  let result;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch('/api/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sessionPayload),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    result = await res.json();
    setEdgeIndicator(false, result.edgeColo);
  } catch {
    setEdgeIndicator(true);
    const localAnalysis = analyzeSession(sessionPayload);
    const passed = localAnalysis.isHuman || localAnalysis.verdict === 'HUMAN';
    result = {
      ...localAnalysis,
      token: passed ? `pohi_2080_offline_demo_${Date.now().toString(36)}` : null,
      tokenExpiresAt: passed ? Date.now() + 60000 : null,
      verifiedBy: 'local-offline-fallback',
      verifiedAt: new Date().toISOString()
    };
  }

  appState.lastResult = result;
  renderVerdictUI(result);
  renderXRayTab(sessionPayload, result);
  appendAuditEntry(sessionPayload, result);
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

function updateStepUI(step, visitedCount, totalNodes, isBot = false) {
  const stepBadge = document.getElementById('stepBadge');
  const nodesBadge = document.getElementById('nodesBadge');
  const prompt = document.getElementById('verifyPrompt');
  const pill = document.getElementById('arenaPill');

  nodesBadge.textContent = `${visitedCount} / ${totalNodes} noduri`;

  if (step === 1) {
    stepBadge.textContent = 'Pas 1 / 2';
    stepBadge.className = 'sp-badge accent';
    prompt.innerHTML = isBot
      ? 'Se execută atacul botului AI — <strong>Pasul 1</strong>...'
      : `Unește toate cele <strong>${totalNodes} noduri</strong> printr-o singură mișcare continuă, în orice ordine.`;
    pill.textContent = isBot ? 'Bot AI — Pasul 1' : 'Pasul 1 — Calibrare naturală';
    pill.className = 'arena-pill';
  } else if (step === 2) {
    stepBadge.textContent = 'Pas 2 / 2';
    stepBadge.className = 'sp-badge notice';
    prompt.innerHTML = isBot
      ? 'Se execută atacul botului AI — <strong>Pasul 2 (perturbație nod interior)</strong>...'
      : `Repetă unirea celor <strong>${totalNodes} noduri</strong> natural. Fii atent la mișcare!`;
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

  renderXRay(document.getElementById('xrayCanvas'), session, res, appState.xrayMode);
  renderPowerLawChart(document.getElementById('powerLawCanvas'), session, res);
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
  // Re-render X-Ray canvases once the panel becomes visible so dimensions are accurate.
  if (tabName === 'xray' && appState.lastSession && appState.lastResult) {
    requestAnimationFrame(() => {
      renderXRay(document.getElementById('xrayCanvas'), appState.lastSession, appState.lastResult, appState.xrayMode);
      renderPowerLawChart(document.getElementById('powerLawCanvas'), appState.lastSession, appState.lastResult);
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

async function startFreshChallenge() {
  document.getElementById('verdictBanner').className = 'verdict-banner';
  appState.challenge = await fetchChallenge();
  if (appState.arena) {
    appState.arena.setChallenge(appState.challenge);
  }
  updateStepUI(1, 0, appState.challenge.nodes.length, false);
}

async function init() {
  appState.challenge = await fetchChallenge();

  appState.arena = initArena(document.getElementById('arenaCanvas'), appState.challenge, {
    onStateChange: ({ step, visitedCount, totalNodes, isBot }) => {
      updateStepUI(step, visitedCount, totalNodes, isBot);
    },
    onPerturbation: () => {
      const pill = document.getElementById('arenaPill');
      pill.textContent = '⚡ Nod interior deplasat — măsurare reflex...';
      pill.className = 'arena-pill notice';
    },
    onInterrupted: () => {
      showToast('Mișcare întreruptă — unește toate nodurile continuu fără să ridici cursorul.');
      updateStepUI(1, 0, appState.challenge.nodes.length, false);
    },
    onComplete: (sessionPayload) => {
      submitForVerification(sessionPayload);
    }
  });

  updateStepUI(1, 0, appState.challenge.nodes.length, false);
  renderAuditLog();

  document.querySelectorAll('.sp-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btnOpenXrayFromVerdict').addEventListener('click', () => switchTab('xray'));
  document.getElementById('btnRetryFromVerdict').addEventListener('click', () => {
    document.getElementById('verdictBanner').className = 'verdict-banner';
    appState.arena.resetArena();
  });
  document.getElementById('btnReset').addEventListener('click', () => {
    document.getElementById('verdictBanner').className = 'verdict-banner';
    appState.arena.resetArena();
  });
  document.getElementById('btnNewChallenge').addEventListener('click', startFreshChallenge);

  document.getElementById('btnSimulateBot').addEventListener('click', () => {
    const level = Number(document.getElementById('botLevelSelect').value) || 1;
    document.getElementById('verdictBanner').className = 'verdict-banner';
    const viewport = appState.arena.getViewport();
    const botSession = generateBotSession(level, appState.challenge, viewport);
    appState.arena.playSyntheticStroke(botSession, (completedBotSession) => {
      submitForVerification(completedBotSession);
    });
  });

  document.querySelectorAll('[data-xray-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.xrayMode = btn.dataset.xrayMode;
      document.querySelectorAll('[data-xray-mode]').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      if (appState.lastSession && appState.lastResult) {
        renderXRay(document.getElementById('xrayCanvas'), appState.lastSession, appState.lastResult, appState.xrayMode);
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

  // Expose a clean global entry point for the SDK demo in DevTools.
  window.Signum = {
    verifyIntent: () => new Promise((resolve) => {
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
