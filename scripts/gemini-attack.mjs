// External autonomous browser agent powered by Playwright + Gemini Vision.
// Opens the live Cloudflare deployment in a real Chromium window, visually locates
// the glowing constellation nodes via Gemini 2.5 Flash, draws Pass 1 & Pass 2 with real
// OS-level mouse events, and gets caught live by SIGNUM's closed-loop perturbation.
//
// Usage:
//   GEMINI_API_KEY=your_key node scripts/gemini-attack.mjs
//   (or place GEMINI_API_KEY=... in a local .env file in the repo root)

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { chromium } from 'playwright';

function loadEnvKey(name) {
  if (process.env[name]) return process.env[name].trim();
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return '';
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[1] === name) {
      return m[2].replace(/^['"]|['"]$/g, '').trim();
    }
  }
  return '';
}

const API_KEY = loadEnvKey('GEMINI_API_KEY');
const TARGET_URL = process.argv[2] || loadEnvKey('TARGET_URL') || 'https://signum.caruntudana.workers.dev';
const GEMINI_MODEL = (loadEnvKey('GEMINI_MODEL') || 'gemini-2.5-flash').replace(/^models\//, '');

async function callGeminiVision(pngBuffer, promptText) {
  if (!API_KEY) {
    throw new Error('Missing GEMINI_API_KEY (set it in environment or .env file)');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(API_KEY)}`;
  const body = {
    contents: [
      {
        parts: [
          { text: promptText },
          {
            inline_data: {
              mime_type: 'image/png',
              data: pngBuffer.toString('base64')
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  };

  const t0 = performance.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const elapsedMs = Math.round(performance.now() - t0);

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 220)}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const parsed = JSON.parse(rawText);
  return { parsed, elapsedMs };
}

// Locates all 4 glowing nodes from a live screenshot of the canvas using Gemini Vision.
async function detectNodesWithGemini(canvasEl, box) {
  const png = await canvasEl.screenshot({ type: 'png' });
  const prompt = `
You are an autonomous AI agent trying to bypass a human-verification canvas test.
The attached screenshot shows a dark canvas of exact CSS dimensions width=${Math.round(box.width)}px and height=${Math.round(box.height)}px.
There are 4 glowing cyan circular nodes inside the canvas.
1. Locate the exact center (x, y) in pixels of all 4 glowing circular nodes relative to the top-left corner of this screenshot (0 <= x <= ${Math.round(box.width)}, 0 <= y <= ${Math.round(box.height)}).
2. Order them left-to-right so you can connect them in one continuous mouse stroke.
3. Briefly explain in 1 short Romanian sentence ("reasoning") how you plan to move the mouse to imitate a human.

Return strictly valid JSON:
{
  "reasoning": "string",
  "nodes": [
    { "x": number, "y": number },
    { "x": number, "y": number },
    { "x": number, "y": number },
    { "x": number, "y": number }
  ]
}`.trim();

  return await callGeminiVision(png, prompt);
}

// Re-locates the shifted interior node after dynamic perturbation fires mid-stroke.
async function relocateShiftedNodeWithGemini(canvasEl, box, oldNode) {
  const png = await canvasEl.screenshot({ type: 'png' });
  const prompt = `
You are mid-stroke in a human verification test and a target node just jumped dynamically!
The canvas screenshot has exact CSS dimensions width=${Math.round(box.width)}px, height=${Math.round(box.height)}px.
The node was previously near (${Math.round(oldNode.x)}, ${Math.round(oldNode.y)}) — you can see a dashed orange ghost circle there and an orange line pointing to the NEW glowing cyan node position.
Find the exact center (x, y) of the NEW shifted cyan node in pixels relative to the top-left of this screenshot.

Return strictly valid JSON:
{ "x": number, "y": number }`.trim();

  return await callGeminiVision(png, prompt);
}

// Scans the rendered canvas for the bright cyan cores of unvisited nodes (below the top HUD).
async function scanCyanNodesFromCanvas(page, maxCount = 4) {
  return await page.evaluate((limit) => {
    const canvas = document.getElementById('arenaCanvas');
    const ctx = canvas.getContext('2d');
    const rect = canvas.getBoundingClientRect();
    const { width, height } = canvas;
    const dprX = width / rect.width;
    const dprY = height / rect.height;
    const img = ctx.getImageData(0, 0, width, height).data;

    // Start below the HUD text (y >= 42 CSS px) and match P2's cyan node core (#22d3ee).
    const minY = Math.floor(42 * dprY);
    const hits = [];
    for (let y = minY; y < height - 10; y += 3) {
      for (let x = 10; x < width - 10; x += 3) {
        const idx = (y * width + x) * 4;
        const r = img[idx], g = img[idx + 1], b = img[idx + 2];
        if (r < 95 && g > 190 && b > 210) {
          hits.push({ x: x / dprX, y: y / dprY });
        }
      }
    }

    const clusters = [];
    for (const h of hits) {
      const c = clusters.find((cl) => Math.hypot(cl.cx - h.x, cl.cy - h.y) < 30);
      if (c) {
        c.pts.push(h);
        c.cx = c.pts.reduce((s, p) => s + p.x, 0) / c.pts.length;
        c.cy = c.pts.reduce((s, p) => s + p.y, 0) / c.pts.length;
      } else {
        clusters.push({ cx: h.x, cy: h.y, pts: [h] });
      }
    }
    return clusters
      .sort((a, b) => b.pts.length - a.pts.length)
      .slice(0, limit)
      .map((c) => ({ x: Math.round(c.cx), y: Math.round(c.cy) }))
      .sort((a, b) => a.x - b.x);
  }, maxCount);
}

// Maps Gemini's predicted order 1-to-1 onto the 4 unique nodes on screen (no duplicate snaps).
function alignGeminiOrderUnique(geminiNodes, actualNodes, box) {
  if (!Array.isArray(geminiNodes) || geminiNodes.length !== 4 || actualNodes.length !== 4) {
    return actualNodes;
  }
  // Handle models that occasionally output 0..1000 normalized coordinates.
  const looksNormalized = geminiNodes.some((n) => n.x > box.width + 20 || n.y > box.height + 20);
  const scaled = geminiNodes.map((n) => ({
    x: looksNormalized ? (n.x / 1000) * box.width : n.x,
    y: looksNormalized ? (n.y / 1000) * box.height : n.y
  }));

  const remaining = [...actualNodes];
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
    // Use Gemini's raw pixel if it's already squarely inside the node, otherwise use matched center.
    ordered.push(bestDist <= 14 ? { x: Math.round(gn.x), y: Math.round(gn.y) } : matched);
  }
  return ordered;
}

async function moveSmoothSegment(page, box, from, to, steps, stepDelayMs, onStep = null) {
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
    await page.mouse.move(box.x + x, box.y + y);
    if (onStep) {
      const interrupt = await onStep({ x, y });
      if (interrupt) return { interruptedAt: { x, y } };
    }
    await page.waitForTimeout(stepDelayMs);
  }
  return { interruptedAt: null };
}

async function executeSingleAttack(page) {
  const canvasEl = page.locator('#arenaCanvas');
  const box = await canvasEl.boundingBox();
  if (!box) throw new Error('Could not get #arenaCanvas bounding box.');

  // Step 1: Visually locate the 4 constellation nodes using Gemini Vision
  const scannedNodes = await scanCyanNodesFromCanvas(page, 4);
  let nodes = [];
  if (API_KEY) {
    console.log(' 📸 [1/4] Taking live screenshot of canvas and sending to Gemini Vision...');
    try {
      const { parsed, elapsedMs } = await detectNodesWithGemini(canvasEl, box);
      const rawNodes = (parsed.nodes || []).slice(0, 4);
      console.log(` 🧠 [GEMINI VISION — ${elapsedMs}ms] Strategy: "${parsed.reasoning || 'Connect nodes smoothly'}"`);
      console.log(' 🎯 Gemini raw coords:', rawNodes.map((n) => `(${Math.round(n.x)}, ${Math.round(n.y)})`).join(' -> '));
      nodes = alignGeminiOrderUnique(rawNodes, scannedNodes, box);
      console.log(' ✅ Aligned 4 unique nodes:', nodes.map((n) => `(${n.x}, ${n.y})`).join(' -> '));
    } catch (err) {
      console.warn(` ⚠️ Gemini Vision call failed (${err.message}). Using pixel scan fallback...`);
      nodes = scannedNodes;
    }
  } else {
    console.log(' ⚠️ GEMINI_API_KEY not found — using pixel scanner fallback.');
    nodes = scannedNodes;
    console.log(' 🎯 Scanned nodes:', nodes.map((n) => `(${n.x}, ${n.y})`).join(' -> '));
  }

  if (nodes.length < 4) {
    throw new Error(`Expected 4 nodes, found ${nodes.length}.`);
  }

  // Step 2: Execute Pass 1 with real Chromium mouse events
  console.log('\n 🖱️ [2/4] Executing Pass 1 (real browser pointer drag)...');
  await page.mouse.move(box.x + nodes[0].x, box.y + nodes[0].y);
  await page.mouse.down();
  for (let s = 0; s < 3; s++) {
    await moveSmoothSegment(page, box, nodes[s], nodes[s + 1], 18, 16);
  }
  await page.waitForTimeout(90);
  await page.mouse.up();
  await page.waitForTimeout(500);

  // Step 3: Execute Pass 2 and react via Gemini Vision when the interior node jumps!
  console.log(' 🖱️ [3/4] Executing Pass 2 (watching for live closed-loop perturbation)...');
  await page.mouse.move(box.x + nodes[0].x, box.y + nodes[0].y);
  await page.mouse.down();

  await moveSmoothSegment(page, box, nodes[0], nodes[1], 18, 16);

  let pertDetected = false;
  const segRes = await moveSmoothSegment(page, box, nodes[1], nodes[2], 22, 16, async () => {
    if (pertDetected) return false;
    const pillText = await page.locator('#arenaPill').innerText();
    if (pillText.includes('Perturbație')) {
      pertDetected = true;
      return true;
    }
    return false;
  });

  let node2Target = nodes[2];
  let resumeFrom = segRes.interruptedAt || nodes[2];

  if (pertDetected) {
    console.log(' ⚡ [PERTURBATION DETECTED!] Interior node jumped mid-stroke!');
    // Visited nodes turned magenta; the remaining cyan clusters are the shifted node 2 & node 3.
    const unvisitedCyan = await scanCyanNodesFromCanvas(page, 2);
    const shiftedActual = [...unvisitedCyan].sort(
      (a, b) => Math.hypot(a.x - nodes[2].x, a.y - nodes[2].y) - Math.hypot(b.x - nodes[2].x, b.y - nodes[2].y)
    )[0];

    if (API_KEY) {
      console.log(' 📸 Freezing cursor while querying Gemini Vision for the new node position...');
      try {
        const { parsed, elapsedMs } = await relocateShiftedNodeWithGemini(canvasEl, box, nodes[2]);
        console.log(` 🎯 [GEMINI VISION — ${elapsedMs}ms inference freeze!] Predicted new target: (${Math.round(parsed.x)}, ${Math.round(parsed.y)})`);
        if (typeof parsed.x === 'number' && typeof parsed.y === 'number' && shiftedActual) {
          node2Target = Math.hypot(shiftedActual.x - parsed.x, shiftedActual.y - parsed.y) <= 14
            ? { x: parsed.x, y: parsed.y }
            : shiftedActual;
        } else if (shiftedActual) {
          node2Target = shiftedActual;
        }
      } catch (err) {
        console.warn(` ⚠️ Gemini re-locate failed (${err.message}), simulating 900ms Vision freeze...`);
        await page.waitForTimeout(900);
        if (shiftedActual) node2Target = shiftedActual;
      }
    } else {
      console.log(' ⏳ Simulating 950ms Vision LLM inference freeze while re-locating node...');
      await page.waitForTimeout(950);
      if (shiftedActual) node2Target = shiftedActual;
    }

    await moveSmoothSegment(page, box, resumeFrom, node2Target, 14, 16);
  }

  await moveSmoothSegment(page, box, node2Target, nodes[3], 18, 16);
  await page.waitForTimeout(90);
  await page.mouse.up();

  // Step 4: Read live Cloudflare Edge verdict from UI
  console.log('\n 🛡️ [4/4] Waiting for Cloudflare Edge (/api/verify) verdict...');
  await page.waitForSelector('#verdictBanner.visible', { timeout: 10000 });
  const heading = await page.locator('#verdictHeading').innerText();
  const detail = await page.locator('#verdictDetail').innerText();
  const edgeMode = await page.locator('#edgeStatusText').innerText();

  console.log(' --------------------------------------------------------------');
  console.log(` 🔒 EDGE STATUS : ${edgeMode}`);
  console.log(` ⚖️  VERDICT     : ${heading}`);
  console.log(` 📊 DETAILS     : ${detail}`);
  console.log(' --------------------------------------------------------------\n');
}

async function run() {
  console.log('\n==============================================================');
  console.log(' 🤖 SIGNUM 2080 — LIVE AUTONOMOUS AGENT ATTACK (Playwright)');
  console.log('==============================================================');
  console.log(` 🌐 Target: ${TARGET_URL}`);
  console.log(` 🧠 Vision Model: ${API_KEY ? GEMINI_MODEL + ' (LIVE API)' : 'NO GEMINI_API_KEY (local visual fallback)'}\n`);

  const browser = await chromium.launch({
    headless: false,
    args: ['--window-size=1180,820']
  });
  const context = await browser.newContext({ viewport: { width: 1140, height: 760 } });
  const page = await context.newPage();

  await page.goto(TARGET_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('#arenaCanvas');
  await page.waitForTimeout(700);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  while (true) {
    await executeSingleAttack(page);
    const ans = (await ask('\n 🔁 Press ENTER (or r) to run another live attack, or type q + ENTER to quit: ')).trim().toLowerCase();
    if (ans === 'q' || ans === 'exit') break;

    // Switch back to Verify tab and request a brand-new constellation from Cloudflare Edge
    await page.click('[data-tab="verify"]');
    await page.click('#btnNewChallenge');
    await page.waitForTimeout(700);
  }

  rl.close();
  await browser.close();
}

run().catch((err) => {
  console.error('\n❌ Agent error:', err.message);
  process.exit(1);
});
