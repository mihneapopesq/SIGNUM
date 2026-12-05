const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Anti-replay în memorie pentru rulare locală (în producție leagă un Cloudflare KV: env.USED_CHALLENGES)
const usedChallenges = new Set();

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
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

async function hmacVerify(secret, message, sigB64Url) {
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, fromBase64Url(sigB64Url), encoder.encode(message));
  } catch {
    return false;
  }
}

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
  const nodes = [];
  const xStep = 0.68 / 3;
  const baseFlip = rand() > 0.5 ? 1 : -1;

  for (let i = 0; i < 4; i++) {
    const rx = Number(Math.max(0.14, Math.min(0.86, 0.16 + i * xStep + (rand() - 0.5) * 0.08)).toFixed(4));
    const wave = i % 2 === 0 ? baseFlip : -baseFlip;
    const ry = Number((wave > 0 ? 0.58 + rand() * 0.24 : 0.18 + rand() * 0.24).toFixed(4));
    nodes.push({ id: i + 1, label: `N${i + 1}`, x: rx, y: ry, rx, ry });
  }

  return {
    nodes,
    perturbationConfig: { minPx: 34, maxPx: 46, trigMinPx: 85, trigMaxPx: 115 }
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = env.CHALLENGE_SECRET || 'dev-challenge-secret-change-in-prod';

    // 1. Generare challenge nou
    if (url.pathname === '/create' && request.method === 'POST') {
      const randBytes = new Uint8Array(16);
      crypto.getRandomValues(randBytes);
      const seed = Array.from(randBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
      const challengeId = `ch_${seed.slice(0, 12)}`;
      const issuedAt = Date.now();
      const expiresAt = issuedAt + 2 * 60 * 1000; // TTL 120s
      const { nodes, perturbationConfig } = generateConstellationFromSeed(seed);

      const payloadB64 = toBase64Url(encoder.encode(JSON.stringify({
        challengeId,
        seed,
        nodes,
        issuedAt,
        expiresAt
      })));
      const sigB64 = await hmacSign(secret, payloadB64);

      return Response.json({
        challengeId,
        seed,
        issuedAt,
        expiresAt,
        challengeToken: `${payloadB64}.${sigB64}`,
        nodes,
        perturbationConfig
      });
    }

    // 2. Validare & consumare atomică (anti-replay)
    if (url.pathname === '/consume' && request.method === 'POST') {
      const { challengeToken } = await request.json().catch(() => ({}));
      if (!challengeToken || typeof challengeToken !== 'string' || !challengeToken.includes('.')) {
        return Response.json({ error: 'Challenge token lipsă sau malformat.' }, { status: 403 });
      }

      const [payloadB64, sigB64] = challengeToken.split('.');
      const valid = await hmacVerify(secret, payloadB64, sigB64);
      if (!valid) {
        return Response.json({ error: 'Semnătură challenge invalidă.' }, { status: 403 });
      }

      const data = JSON.parse(decoder.decode(fromBase64Url(payloadB64)));
      if (Date.now() > data.expiresAt) {
        return Response.json({ error: 'Challenge expirat.' }, { status: 403 });
      }

      const alreadyUsed = env.USED_CHALLENGES
        ? Boolean(await env.USED_CHALLENGES.get(data.challengeId))
        : usedChallenges.has(data.challengeId);

      if (alreadyUsed) {
        return Response.json({ error: 'Replay detectat: challenge deja consumat.' }, { status: 403 });
      }

      if (env.USED_CHALLENGES) {
        await env.USED_CHALLENGES.put(data.challengeId, '1', { expirationTtl: 180 });
      } else {
        usedChallenges.add(data.challengeId);
      }

      return Response.json({
        challengeId: data.challengeId,
        seed: data.seed,
        nodes: data.nodes
      });
    }

    return new Response('Not found', { status: 404 });
  }
};