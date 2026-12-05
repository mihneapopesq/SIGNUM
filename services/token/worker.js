const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = env.SIGNUM_HMAC_SECRET || 'dev-token-secret-change-in-prod';

    // 1. Emitere token efemer (60s)
    if (url.pathname === '/issue' && request.method === 'POST') {
      const { sid, score, mode } = await request.json();
      const tokenExpiresAt = Date.now() + 60 * 1000;
      const payloadObj = {
        ver: 'pohi-2080-v1',
        sid: sid || 'local',
        score,
        mode: mode || 'unknown',
        exp: tokenExpiresAt
      };
      const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payloadObj)));
      const sigB64 = await hmacSign(secret, payloadB64);

      return Response.json({
        token: `pohi_2080_${payloadB64}.${sigB64}`,
        tokenExpiresAt
      });
    }

    // 2. Verificare semnătură token
    if (url.pathname === '/verify' && request.method === 'POST') {
      const { token } = await request.json().catch(() => ({}));
      const rawToken = String(token || '').trim();

      if (!rawToken.startsWith('pohi_2080_') || !rawToken.includes('.')) {
        return Response.json({ valid: false, reason: 'Format invalid (se așteaptă prefixul pohi_2080_).' });
      }

      const parts = rawToken.slice('pohi_2080_'.length).split('.');
      if (parts.length !== 2) {
        return Response.json({ valid: false, reason: 'Structură HMAC malformată.' });
      }

      const [payloadB64, sigB64] = parts;
      const sigOk = await hmacVerify(secret, payloadB64, sigB64);
      if (!sigOk) {
        return Response.json({ valid: false, reason: 'Semnătură HMAC-SHA256 invalidă (token modificat sau falsificat).' });
      }

      let decoded;
      try {
        decoded = JSON.parse(decoder.decode(fromBase64Url(payloadB64)));
      } catch {
        return Response.json({ valid: false, reason: 'Payload corupt.' });
      }

      const expired = Boolean(decoded.exp && Date.now() > decoded.exp);
      return Response.json({
        valid: !expired,
        expired,
        reason: expired ? 'Semnătură validă, dar token-ul (60s) a expirat.' : 'Semnătură HMAC-SHA256 validă și activă.',
        claims: decoded
      });
    }

    return new Response('Not found', { status: 404 });
  }
};