function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

async function callServiceJson(binding, serviceName, path, init) {
  if (!binding) {
    return { ok: false, status: 503, data: { error: `Serviciul ${serviceName} nu este conectat (Service Binding lipsă).` } };
  }
  try {
    const res = await binding.fetch(`https://internal${path}`, init);
    const data = await res.json().catch(() => null);
    if (!data) {
      return { ok: false, status: res.ok ? 502 : res.status, data: { error: `Răspuns invalid de la ${serviceName} (HTTP ${res.status}).` } };
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      data: { error: `Serviciul ${serviceName} este indisponibil (${err?.message || 'connection error'}).` }
    };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const colo = request.cf?.colo || 'LOCAL-EDGE';

    // GET /api/challenge -> delegă la Challenge Service
    if (url.pathname === '/api/challenge' && request.method === 'GET') {
      const ch = await callServiceJson(env.CHALLENGE_SVC, 'signum-challenge-svc', '/create', { method: 'POST' });
      if (!ch.ok) {
        return jsonResponse({ error: ch.data.error || 'Nu s-a putut genera challenge-ul.' }, ch.status);
      }
      return jsonResponse({ ...ch.data, edgeRegion: colo });
    }

    // POST /api/verify -> Challenge (anti-replay) -> Biometrics -> Token
    if (url.pathname === '/api/verify' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.pass1) || !Array.isArray(body.pass2)) {
        return jsonResponse({ error: 'Invalid JSON payload' }, 400);
      }

      // 1. Validare și consumare atomică a challenge-ului
      const ch = await callServiceJson(env.CHALLENGE_SVC, 'signum-challenge-svc', '/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeToken: body.challengeToken })
      });

      if (!ch.ok) {
        return jsonResponse({
          verdict: 'BOT',
          isHuman: false,
          overallScore: 0,
          challengeValid: false,
          error: ch.data.error || 'Challenge respins.',
          metrics: {}
        }, ch.status >= 500 ? ch.status : 403);
      }
      const serverChallenge = ch.data;

      // 2. Evaluare biometrică strict pe server
      const bio = await callServiceJson(env.BIOMETRICS_SVC, 'signum-biometrics-svc', '/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pass1: body.pass1,
          pass2: body.pass2,
          serverNodes: serverChallenge.nodes,
          nodes: body.nodes,
          shiftedNode: body.shiftedNode,
          viewport: body.viewport
        })
      });
      if (!bio.ok) {
        return jsonResponse({
          verdict: 'BOT',
          isHuman: false,
          overallScore: 0,
          challengeValid: true,
          error: bio.data.error || 'Eroare la evaluarea biometrică.',
          metrics: {}
        }, bio.status);
      }
      const analysis = bio.data;

      // 3. Emitere token doar pentru HUMAN
      let token = null;
      let tokenExpiresAt = null;
      if (analysis.isHuman || analysis.verdict === 'HUMAN') {
        const tok = await callServiceJson(env.TOKEN_SVC, 'signum-token-svc', '/issue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sid: serverChallenge.challengeId,
            score: analysis.overallScore,
            mode: analysis.sensorMode
          })
        });
        if (!tok.ok) {
          return jsonResponse({
            verdict: 'BOT',
            isHuman: false,
            overallScore: analysis.overallScore,
            challengeValid: true,
            error: tok.data.error || 'Eroare la emiterea token-ului HMAC.',
            metrics: analysis.metrics || {}
          }, tok.status);
        }
        ({ token, tokenExpiresAt } = tok.data);
      }

      // 4. Anti-oracle: în producție ascunde metricile interne; în demo le păstrează pentru tab-ul X-Ray
      const isDemo = env.ENVIRONMENT !== 'production';
      const payload = isDemo
        ? { ...analysis, token, tokenExpiresAt }
        : { verdict: analysis.verdict, isHuman: analysis.isHuman, token, tokenExpiresAt };

      return jsonResponse({
        ...payload,
        challengeValid: true,
        verifiedBy: 'cloudflare-microservices-edge',
        edgeColo: colo,
        verifiedAt: new Date().toISOString()
      });
    }

    // POST /api/verify-token -> delegă la Token Service
    if (url.pathname === '/api/verify-token' && request.method === 'POST') {
      const body = await request.text();
      const tok = await callServiceJson(env.TOKEN_SVC, 'signum-token-svc', '/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      return jsonResponse(tok.data, tok.status);
    }

    // Fișiere statice DOAR din ./public
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  }
};