import { analyzeSession } from './biometrics-engine.js';

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/analyze' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body || !Array.isArray(body.pass1) || !Array.isArray(body.pass2)) {
        return Response.json({ verdict: 'BOT', isHuman: false, overallScore: 0, error: 'Payload invalid.' }, { status: 400 });
      }

      // Scalăm nodurile autoritative de pe server la viewport-ul sesiunii (nu avem încredere în nodurile clientului)
      const w = Number(body.viewport?.width) || 700;
      const h = Number(body.viewport?.height) || 390;
      const authoritativeNodes = Array.isArray(body.serverNodes) && body.serverNodes.length === 4
        ? body.serverNodes.map((n, i) => ({ id: n.id || i + 1, x: n.x * w, y: n.y * h }))
        : body.nodes || [];

      const analysis = analyzeSession({
        pass1: body.pass1,
        pass2: body.pass2,
        nodes: authoritativeNodes,
        shiftedNode: body.shiftedNode || null
      });

      return Response.json(analysis);
    }

    return new Response('Not found', { status: 404 });
  }
};