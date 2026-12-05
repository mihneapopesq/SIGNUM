// Cloudflare Edge Worker for SIGNUM 2080.
// Handles challenge generation, server-side biometric verification,
// HMAC-SHA256 token signing/validation, and static asset fallback.

import { analyzeSession } from './biometrics-engine.js';

const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

async function hmacVerify(secret, message, signatureB64Url) {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = fromBase64Url(signatureB64Url);
    return await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(message));
  } catch {
    return false;
  }
}

// Simple seeded PRNG so node layouts are reproducible from a challenge seed.
function mulberry32(seedInt) {
  let a = seedInt >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateConstellationFromSeed(seedHex) {
  const seedInt = parseInt(seedHex.slice(0, 8), 16) || 0x2080cafe;
  const rand = mulberry32(seedInt);

  // Match P2 arena's 4-node normalized format ({ x, y } in 0..1) while keeping rx/ry aliases.
  const nodeCount = 4;
  const nodes = [];
  const xStep = 0.68 / (nodeCount - 1);
  const baseFlip = rand() > 0.5 ? 1 : -1;

  for (let i = 0; i < nodeCount; i++) {
    const rx = Number(Math.max(0.14, Math.min(0.86, 0.16 + i * xStep + (rand() - 0.5) * 0.08)).toFixed(4));
    const wave = i % 2 === 0 ? baseFlip : -baseFlip;
    const ry = Number((wave > 0 ? 0.58 + rand() * 0.24 : 0.18 + rand() * 0.24).toFixed(4));
    nodes.push({ id: i + 1, label: `N${i + 1}`, x: rx, y: ry, rx, ry });
  }

  return {
    nodes,
    perturbationConfig: {
      minPx: 26,
      maxPx: 42,
      trigMinPx: 75,
      trigMaxPx: 115
    }
  };
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

async function callGeminiVisionEdge(apiKey, modelName, imageBase64, promptText) {
  const cleanModel = String(modelName || 'gemini-2.5-flash').replace(/^models\//, '');
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const t0 = Date.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: promptText },
            { inline_data: { mime_type: 'image/png', data: imageBase64 } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json'
      }
    })
  });
  const elapsedMs = Date.now() - t0;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 180)}`);
  }
  const data = await res.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return { parsed: JSON.parse(raw), elapsedMs, model: cleanModel };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = env.SIGNUM_HMAC_SECRET || 'dev-fallback-secret-set-env-in-cloudflare';
    const hasConfiguredSecret = Boolean(env.SIGNUM_HMAC_SECRET);

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/api/challenge' && request.method === 'GET') {
      const randBytes = new Uint8Array(16);
      crypto.getRandomValues(randBytes);
      const seed = Array.from(randBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
      const challengeId = `ch_${seed.slice(0, 12)}`;
      const issuedAt = Date.now();
      const expiresAt = issuedAt + 5 * 60 * 1000;

      const { nodes, perturbationConfig } = generateConstellationFromSeed(seed);
      const challengePayload = toBase64Url(encoder.encode(JSON.stringify({
        challengeId,
        seed,
        issuedAt,
        expiresAt
      })));
      const challengeSig = await hmacSign(secret, challengePayload);

      return jsonResponse({
        challengeId,
        seed,
        issuedAt,
        expiresAt,
        challengeToken: `${challengePayload}.${challengeSig}`,
        nodes,
        perturbationConfig,
        edgeRegion: request.cf?.colo || 'EDGE'
      });
    }

    if (url.pathname === '/api/verify' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'Invalid JSON payload' }, 400);
      }

      let challengeValid = null;
      if (body.challengeToken && typeof body.challengeToken === 'string' && body.challengeToken.includes('.')) {
        const [payloadB64, sigB64] = body.challengeToken.split('.');
        challengeValid = await hmacVerify(secret, payloadB64, sigB64);
      }

      // Run biometric evaluation server-side so the client cannot forge the verdict.
      const analysis = analyzeSession(body);

      let token = null;
      let tokenExpiresAt = null;

      if (analysis.isHuman || analysis.verdict === 'HUMAN') {
        tokenExpiresAt = Date.now() + 60 * 1000;
        const tokenPayloadObj = {
          ver: 'pohi-2080-v1',
          sid: body.sessionHash || body.challengeId || 'local',
          score: analysis.overallScore,
          mode: analysis.sensorMode || 'unknown',
          exp: tokenExpiresAt
        };
        const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(tokenPayloadObj)));
        const sigB64 = await hmacSign(secret, payloadB64);
        token = `pohi_2080_${payloadB64}.${sigB64}`;
      }

      return jsonResponse({
        ...analysis,
        token,
        tokenExpiresAt,
        challengeValid,
        verifiedBy: hasConfiguredSecret ? 'cloudflare-edge-hmac' : 'cloudflare-edge-dev',
        edgeColo: request.cf?.colo || 'EDGE',
        verifiedAt: new Date().toISOString()
      });
    }

    // Allows checking token authenticity and demonstrating tamper rejection.
    if (url.pathname === '/api/verify-token' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ valid: false, reason: 'Invalid JSON' }, 400);
      }

      const rawToken = String(body.token || '').trim();
      if (!rawToken.startsWith('pohi_2080_') || !rawToken.includes('.')) {
        return jsonResponse({ valid: false, reason: 'Invalid token format (expected pohi_2080_ prefix)' });
      }

      const stripped = rawToken.slice('pohi_2080_'.length);
      const parts = stripped.split('.');
      if (parts.length !== 2) {
        return jsonResponse({ valid: false, reason: 'Malformed HMAC token structure' });
      }

      const [payloadB64, sigB64] = parts;
      const sigOk = await hmacVerify(secret, payloadB64, sigB64);
      if (!sigOk) {
        return jsonResponse({ valid: false, reason: 'Invalid HMAC-SHA256 signature (token modified or forged)' });
      }

      let decoded = null;
      try {
        decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
      } catch {
        return jsonResponse({ valid: false, reason: 'Corrupted token payload' });
      }

      const expired = Boolean(decoded.exp && Date.now() > decoded.exp);
      return jsonResponse({
        valid: !expired,
        expired,
        reason: expired ? 'Valid signature, but the ephemeral token (60s) has expired' : 'Valid and active HMAC-SHA256 signature',
        claims: decoded
      });
    }

    // Live Gemini Vision agent endpoint: receives a real canvas PNG screenshot from the browser
    // and asks Gemini to visually locate the glowing constellation nodes (or the shifted node).
    if (url.pathname === '/api/llm-attack' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'Invalid JSON payload' }, 400);
      }

      const apiKey = env.GEMINI_API_KEY || '';
      const mode = body.mode === 'relocate' ? 'relocate' : 'detect';
      const w = Math.round(Number(body.width) || 680);
      const h = Math.round(Number(body.height) || 370);
      const rawImg = String(body.imageBase64 || '').replace(/^data:image\/\w+;base64,/, '');

      if (!apiKey) {
        return jsonResponse({
          live: false,
          mode,
          reason: 'GEMINI_API_KEY is not configured in Cloudflare Secrets yet',
          elapsedMs: 880
        });
      }

      if (!rawImg) {
        return jsonResponse({ error: 'Missing imageBase64 screenshot' }, 400);
      }

      const prompt = mode === 'detect'
        ? `You are an autonomous AI agent trying to pass a human-verification canvas test.
The screenshot has CSS dimensions width=${w}px, height=${h}px and shows 4 glowing cyan circular nodes.
Locate the center (x, y) in pixels of all 4 nodes (0 <= x <= ${w}, 0 <= y <= ${h}), ordered left-to-right, and write 1 short natural English sentence ("reasoning") explaining how you try to mimic a human.
Return strict JSON: { "reasoning": "string", "nodes": [{"x":number,"y":number},{"x":number,"y":number},{"x":number,"y":number},{"x":number,"y":number}] }`
        : `You are mid-stroke and a target node just jumped dynamically!
The canvas screenshot has CSS dimensions width=${w}px, height=${h}px.
The node was previously near (${Math.round(body.oldNode?.x || 0)}, ${Math.round(body.oldNode?.y || 0)}) where a dashed orange ring appears, with an orange line pointing to the NEW glowing cyan node.
Return strict JSON with the new cyan node center in pixels: { "x": number, "y": number }`;

      try {
        const primaryModel = env.GEMINI_MODEL || 'gemini-2.5-flash';
        const out = await callGeminiVisionEdge(apiKey, primaryModel, rawImg, prompt);
        return jsonResponse({
          live: true,
          mode,
          model: out.model,
          elapsedMs: out.elapsedMs,
          data: out.parsed
        });
      } catch (err) {
        return jsonResponse({
          live: false,
          mode,
          error: err.message,
          elapsedMs: 900
        });
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  }
};
