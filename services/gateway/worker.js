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

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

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

    // POST /api/llm-attack -> Live Gemini Vision agent endpoint
    if (url.pathname === '/api/llm-attack' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body) {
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

    // Fișiere statice DOAR din ./public
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (url.pathname === '/signum-widget.js') {
        const headers = new Headers(assetRes.headers);
        headers.set('Access-Control-Allow-Origin', '*');
        headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
        return new Response(assetRes.body, { status: assetRes.status, statusText: assetRes.statusText, headers });
      }
      return assetRes;
    }
    return new Response('Not found', { status: 404 });
  }
};