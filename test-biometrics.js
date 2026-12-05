import fs from "node:fs";
import { analyzeSession } from "./services/biometrics/biometrics-engine.js";

const nodes = [
  { id: 1, x: 100, y: 100 },
  { id: 2, x: 320, y: 100 },
  { id: 3, x: 320, y: 320 },
  { id: 4, x: 100, y: 320 }
];

// ============================================================================
// 1. FIXTURES EXISTENTE
// ============================================================================
const humanFixture = JSON.parse(fs.readFileSync("./fixtures/human.json", "utf-8"));
const botFixture = JSON.parse(fs.readFileSync("./fixtures/bot.json", "utf-8"));

// ============================================================================
// 2. GENERATOR DE TRAIECTORII UMANE (Mouse, Senior cu tremor, Telefon rapid)
// ============================================================================
function generateHumanProfile(profile) {
  const shiftedNode = {
    id: 4,
    oldX: 100,
    oldY: 320,
    newX: 145,
    newY: 295,
    perturbationTime: 0
  };

  function buildPass(isSecondPass, tStart) {
    const pts = [];
    let t = tStart;
    const isPen = profile === "wacom_expert";
    const speedFactor = profile === "senior_tremor" ? 1.55 : profile === "mobile_fast" ? 0.78 : 1.0;
    const tremorAmp = profile === "senior_tremor" ? 2.4 : 0.65;

    let currentTarget4 = { x: 100, y: 320 };
    let perturbed = false;
    let reacted = false;

    for (let seg = 0; seg < 3; seg++) {
      const p0 = seg === 0 ? nodes[0] : pts[pts.length - 1];
      let p1 = seg === 2 ? currentTarget4 : nodes[seg + 1];
      const steps = isSecondPass && seg === 2 ? 60 : Math.round(28 * speedFactor);

      // Curbură anatomică asimetrică (arcul încheieturii)
      const arcSign = seg % 2 === 0 ? -1 : 1;
      const arcHeight = 14 + Math.random() * 10;

      for (let s = 1; s <= steps; s++) {
        const u = s / steps;

        // Profil de viteză bell-shaped (accelerează la mijloc, frânează la noduri -> Legea Fitts + 2/3)
        const eased = 0.5 - 0.5 * Math.cos(Math.PI * u);

        // Declanșăm perturbația la u > 0.55 pe ultimul segment
        if (isSecondPass && seg === 2 && !perturbed && u > 0.55) {
          perturbed = true;
          shiftedNode.perturbationTime = t;
        }

        // Latență biologică (180–260ms) + overshoot înainte de schimbarea direcției
        if (perturbed && !reacted && (t - shiftedNode.perturbationTime) >= (profile === "senior_tremor" ? 270 : 195)) {
          reacted = true;
          p1 = { x: shiftedNode.newX, y: shiftedNode.newY };
        }

        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;

        // Tremor fiziologic de joasă frecvență (5–12 Hz)
        const physTremorX = Math.sin(t * 0.055) * tremorAmp + (Math.random() - 0.5) * 0.4;
        const physTremorY = Math.cos(t * 0.048) * tremorAmp + (Math.random() - 0.5) * 0.4;

        const curveOffset = Math.sin(eased * Math.PI) * arcHeight * arcSign;

        const x = p0.x + dx * eased + nx * curveOffset + physTremorX;
        const y = p0.y + dy * eased + ny * curveOffset + physTremorY;

        // Jitter hardware natural la polling (între 7ms și 24ms)
        const dt = (8 + Math.random() * 15) * speedFactor;
        t += dt;

        // Presiune dinamică (crește în mijlocul mișcării și la corecție, scade la noduri)
        const pressure = isPen
          ? Number((0.25 + 0.52 * Math.sin(eased * Math.PI) + (Math.random() - 0.5) * 0.06).toFixed(3))
          : 0.5;

        pts.push({
          x: Number(x.toFixed(2)),
          y: Number(y.toFixed(2)),
          t: Number(t.toFixed(2)),
          pressure,
          pointerType: isPen ? "pen" : profile === "mobile_fast" ? "touch" : "mouse"
        });
      }
    }
    return pts;
  }

  return {
    sessionHash: `sim_${profile}`,
    nodes,
    shiftedNode,
    pass1: buildPass(false, 100),
    pass2: buildPass(true, 2600)
  };
}

// ============================================================================
// 3. GENERATOR DE BOȚI (Nivel 2: Zgomot + Sleep | Nivel 3: Informat 2/3)
// ============================================================================
function generateBotProfile(level) {
  const shiftedNode = {
    id: 4,
    oldX: 100,
    oldY: 320,
    newX: 145,
    newY: 295,
    perturbationTime: 0
  };

  function buildBotPass(isSecondPass, tStart) {
    const pts = [];
    let t = tStart;
    let pEnd4 = { x: 100, y: 320 };
    let perturbed = false;

    for (let seg = 0; seg < 3; seg++) {
      const p0 = seg === 0 ? nodes[0] : pts[pts.length - 1];
      let p1 = seg === 2 ? pEnd4 : nodes[seg + 1];
      const steps = 24;

      for (let s = 1; s <= steps; s++) {
        let u = s / steps;
        if (level >= 2) u = 0.5 - 0.5 * Math.cos(Math.PI * u);

        if (isSecondPass && seg === 2 && !perturbed && u > 0.55) {
          perturbed = true;
          shiftedNode.perturbationTime = t;

          if (level === 2) {
            // Bot Nivel 2: Pune un sleep() artificial de 210ms (ingheață pe loc)
            t += 210;
            pts.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y, t, pressure: 0.5, pointerType: "bot" });
          }
          p1 = { x: shiftedNode.newX, y: shiftedNode.newY };
        }

        let x = p0.x + (p1.x - p0.x) * u;
        let y = p0.y + (p1.y - p0.y) * u;

        if (level === 2) {
          // Zgomot alb Math.random() agresiv (strică jerk-ul)
          x += (Math.random() - 0.5) * 9;
          y += (Math.random() - 0.5) * 9;
        } else if (level === 3) {
          // Curbă sinusoidală artificială perfectă
          y -= Math.sin(u * Math.PI) * 16;
        }

        t += 16.6; // Timer sintetic fix 60Hz
        pts.push({
          x: Number(x.toFixed(2)),
          y: Number(y.toFixed(2)),
          t: Number(t.toFixed(2)),
          pressure: 0.5,
          pointerType: "bot"
        });
      }
    }
    return pts;
  }

  return {
    sessionHash: `sim_bot_lvl_${level}`,
    nodes,
    shiftedNode,
    pass1: buildBotPass(false, 100),
    pass2: buildBotPass(true, 1800)
  };
}

// ============================================================================
// RULARE BENCHMARK COMPLET (7 SCENARII)
// ============================================================================
const scenarios = [
  { name: "1. Fixture Om (Wacom)", data: humanFixture },
  { name: "2. Om Mouse Laptop (presiune statică)", data: generateHumanProfile("mouse_laptop") },
  { name: "3. Om Senior cu Tremor Fiziologic", data: generateHumanProfile("senior_tremor") },
  { name: "4. Om Telefon Touch (rapid)", data: generateHumanProfile("mobile_fast") },
  { name: "5. Fixture Bot Nivel 1 (liniar)", data: botFixture },
  { name: "6. Bot Nivel 2 (zgomot random + sleep)", data: generateBotProfile(2) },
  { name: "7. Bot Nivel 3 (curbă + viteză clopot)", data: generateBotProfile(3) }
];

for (const sc of scenarios) {
  const res = analyzeSession(sc.data);
  console.log(`\n=== ${sc.name} ===`);
  console.log(`Verdict: ${res.verdict} | Scor: ${res.overallScore}/100 | Senzor: ${res.sensorMode}`);
  console.table(res.metrics);
}