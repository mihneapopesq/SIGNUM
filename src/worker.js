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

  // Pick 4 to 6 nodes (biased toward 5-6 for richer curvature samples).
  const counts = [5, 5, 6, 6, 4];
  const nodeCount = counts[Math.floor(rand() * counts.length)];

  const nodes = [];
  const xStep = 0.74 / Math.max(1, nodeCount - 1);
  const baseFlip = rand() > 0.5 ? 1 : -1;

  for (let i = 0; i < nodeCount; i++) {
    const rx = Math.max(0.11, Math.min(0.89, 0.13 + i * xStep + (rand() - 0.5) * 0.08));
    const wave = i % 2 === 0 ? baseFlip : -baseFlip;
    const ry = wave > 0 ? 0.56 + rand() * 0.25 : 0.20 + rand() * 0.24;
    nodes.push({
      id: i + 1,
      label: `N${i + 1}`,
      rx: Number(rx.toFixed(4)),
      ry: Number(ry.toFixed(4))
    });
  }

  // Always pick an interior node for perturbation (never the first or last one).
  const interiorChoices = [];
  for (let step = 1; step <= nodeCount - 2; step++) interiorChoices.push(step);
  const targetVisitStep = interiorChoices[Math.floor(rand() * interiorChoices.length)];

  return {
    nodes,
    perturbationConfig: {
      targetVisitStep,
      triggerRadiusRatio: Number((0.18 + rand() * 0.05).toFixed(3)),
      shiftRatio: Number((0.062 + rand() * 0.02).toFixed(3)),
      directionSign: rand() > 0.5 ? 1 : -1
    }
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = env.SIGNUM_HMAC_SECRET || 'dev-fallback-secret-set-env-in-cloudflare';
    const hasConfiguredSecret = Boolean(env.SIGNUM_HMAC_SECRET);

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

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  }
};
