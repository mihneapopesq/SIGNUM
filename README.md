# SIGNUM 2080: Proof of Human Intent (PoHI)

> **CAPTCHA is dead. Prove humanity through motor reflex.**  
> Built for **Hackathon 2080** (*"Are you human? CAPTCHA is dead. Prove it differently."*).

## Live Deployment (Cloudflare Edge)

SIGNUM 2080 runs live in production on **Cloudflare Workers** as 4 serverless microservices connected through Cloudflare Service Bindings:

| Destination | Cloudflare URL | What you can test |
| :--- | :--- | :--- |
| **Main App (Client Login + AI Attacks)** | https://signum.caruntudana.workers.dev | Real human verification, live **Gemini Vision Agent** attack, and Bot Levels 1 to 3 |
| **Live X-Ray Console (Second Screen)** | https://signum.caruntudana.workers.dev/?view=xray | Real-time sync: speed/pressure heatmaps, Log-Log Two-Thirds Power Law chart, and all 6 scores |
| **Drop-in `<signum-verify>` Embed Demo** | https://signum.caruntudana.workers.dev/embed-demo.html | External light-mode host page integrating SIGNUM in 2 lines of HTML (Shadow DOM) |

---

## 1. The Problem & Our Thesis: What Are Humans Unbeatable At?

By 2080, autonomous AI agents and Vision LLMs can see images, solve puzzles, and mimic human clicks faster than people can. Traditional *"I am not a robot"* checkboxes no longer separate humans from machines. Instead, they frustrate real users, exclude visually impaired people, and rely on invasive cookies and behavioral tracking.

**The SIGNUM 2080 thesis:**
- **Humans do not compute their imperfection; they experience it physically.**
- An AI can approximate static trajectories mathematically (Bezier curves, synthetic noise), but under an **unexpected real-time perturbation**, it hits an unavoidable trade-off:
  - **Programmatic / mathematical bots** redirect unnaturally fast (`< 55 ms`) with no physical hand inertia (*overshoot*), run on a fixed clock (`16.67 ms`), or produce overly smooth / symmetric velocity curves.
  - **Autonomous Vision LLM agents (e.g., Gemini Vision)** must perceive the target jump (screenshot -> API inference -> action), introducing a **measurable freeze (`> 280 ms` -> `artificial freeze`)**.
- **Our goal:** shift verification from **"what you see"** (cognition, now solved by AI) to **"how your nervous system reacts"** (biology and visual-motor reflex), in ~3 seconds, with zero puzzles and zero tracking.

---

## 2. How It Works (~3-Second UX)

1. **Step 1:** Connect all **4 dots** on the 2D canvas in one continuous stroke (works across mouse, trackpad, touch, and stylus/Wacom).
2. **Step 2:** Repeat the path. As the pointer approaches the 3rd node, **the node jumps perpendicularly** (34 to 46 px), triggering an involuntary visual-motor reflex and physical inertia (*overshoot*).
3. **Server-side Verdict:** The biometrics engine evaluates raw sensor points (`PointerEvent` + `getCoalescedEvents()`) strictly on the server and returns **`HUMAN`**, **`RETRY`** (non-punitive borderline state), or **`BOT`**.

---

## 3. The 6 Neuro-Kinematic Metrics (Mathematical Foundation)

All 6 metrics run **100% server-side** inside [`services/biometrics/biometrics-engine.js`](services/biometrics/biometrics-engine.js) against **authoritative server-side node coordinates** (the browser only sends raw `{ x, y, t, pressure, pointerType }` samples):

| # | Metric | Scientific basis & formula | What it catches | Weight *(Stylus / Mouse)* |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Two-Thirds Power Law** | `v(t) = K * R(t)^(1/3)` *(Lacquaniti, 1983)*: Menger curvature + Pearson correlation (`beta ~ 0.33`) | Linear bots or speeds uncorrelated with path curvature | `16%` / `20%` |
| **2** | **Fitts's Law & Asymmetry** | `decelRatio = v_cruise / v_approach` *(Fitts, 1954)* + velocity peak asymmetry | Constant-speed bots (`< 1.12x`) and perfectly symmetric cosine bells (`50%`) | `16%` / `20%` |
| **3** | **Jerk & Micro-Tremor** | 3rd derivative of position: `j = d3x / dt3` (`jerkCV = sigma / mu` + `flipRate`) | Overly smooth Bezier curves (`flip < 28%`) and synthetic `Math.random()` noise (`flip > 82%`) | `15%` / `18%` |
| **4** | **Contact Pressure Dynamics** | Real pressure variance on stylus/Wacom; automatic fallback on mouse/trackpad | Static/spoofed pen input without penalizing mouse or laptop users | `15%` / `0%` |
| **5** | **Perturbation Reflex & Inertia** | Velocity projection onto shift vector (`v . u_shift`) + *overshoot* in the first `140 ms` | Instant bots (`< 55 ms`, no inertia) and Vision AI (`maxInferenceGap > 280 ms`) | `24%` / `26%` |
| **6** | **Consistency & Timing Jitter** | Pre-perturbation Pass 1 vs. Pass 2 diff (`prePathDiff`) + event interval `dtIQR` | Cloned replay strokes (`< 4.5 px`) and fixed `16.67 ms` synthetic clocks | `14%` / `16%` |

---

## 4. Serverless Edge Architecture (Cloudflare Workers)

SIGNUM uses an **API Gateway + 4 Serverless Microservices** architecture on **Cloudflare Workers**, connected via **Cloudflare Service Bindings** (zero-hop internal RPC, ~1 ms CPU time):

```mermaid
flowchart LR
  Client["Client (Browser)<br/>Login UI · 2D Canvas · &lt;signum-verify&gt; · Live X-Ray"]

  subgraph CF["Cloudflare Edge · 4 Serverless Microservices (Service Bindings)"]
    GW["API Gateway (signum)<br/>Public Entry · Static UI (./public) · /api/* · ~1ms CPU"]
    CH["Challenge Service<br/>4-Node Constellation · HMAC 120s · Atomic Anti-Replay"]
    BIO["Biometrics Service<br/>6 Neuro-Kinematic Metrics · Server Nodes → HUMAN / RETRY / BOT"]
    TOK["Token Service<br/>60s Ephemeral Token (pohi_2080_...) · HMAC-SHA256 · Zero PII"]

    GW -->|"POST /create · /consume"| CH
    GW -->|"POST /analyze"| BIO
    GW -->|"POST /issue · /verify"| TOK
  end

  Gemini["Gemini Vision API<br/>Live AI Attack Demo"]

  Client -->|"GET /api/challenge<br/>POST /api/verify"| GW
  GW -->|"200 OK · Verdict + 60s Token"| Client
  GW -.->|"POST /api/llm-attack (HTTPS)"| Gemini
```

### Microservice Responsibilities
- **API Gateway (`signum`, [`services/gateway/worker.js`](services/gateway/worker.js)):** Single public entry point serving static assets (`./public`), handling CORS, and orchestrating `Challenge -> Biometrics -> Token` (plus `/api/llm-attack` for the live Gemini Vision attack demo).
- **Challenge Service (`signum-challenge-svc`, [`services/challenge/worker.js`](services/challenge/worker.js)):** Generates a fresh 4-node constellation and a signed HMAC-SHA256 `challengeToken` (120s TTL) with atomic one-time consumption to prevent replay attacks.
- **Biometrics Service (`signum-biometrics-svc`, [`services/biometrics/worker.js`](services/biometrics/worker.js)):** Evaluates all 6 neuro-kinematic metrics strictly on the server against authoritative nodes and outputs `HUMAN`, `RETRY`, or `BOT`.
- **Token Service (`signum-token-svc`, [`services/token/worker.js`](services/token/worker.js)):** Issues and verifies 60-second ephemeral `pohi_2080_<payload>.<sig>` tokens signed with HMAC-SHA256.

---

## 5. Privacy-by-Design, GDPR & Security

- **No database, no AI training data:** User strokes are evaluated ephemerally in memory (~1 ms) and discarded immediately. No biometric trajectories are stored, so neither SIGNUM nor any third party can train AI models on user movement data.
- **Zero PII & GDPR-friendly:** No cookies, no IP profiling, no browser fingerprinting, and no personal data collected.
- **60s Ephemeral Token (`pohi_2080_...`):** An anonymous, cryptographically signed HMAC-SHA256 pass (`{ ver, sid, score, mode, exp }`). When a host backend calls `POST /api/verify-token`, the Token Service performs a stateless check of: (1) token format, (2) HMAC-SHA256 integrity, and (3) the 60-second expiration timestamp.
- **Anti-Oracle Protection:** In `demo` mode, metric breakdowns are returned to power the live X-Ray console. In `production` mode, clients only receive the verdict and ephemeral token so attackers cannot reverse-engineer thresholds.

---

## 6. SIGNUM vs. Existing Solutions

| Criterion | reCAPTCHA / hCaptcha | Turnstile / Friendly Captcha | **SIGNUM 2080** |
| :--- | :--- | :--- | :--- |
| **Resilient to Vision AI (2080)** | No *(AI solves visual puzzles)* | Partial *(browser signals)* | **Yes *(biological reflex + perturbation)*** |
| **Privacy** | Cookies & IP tracking | Reduced tracking | **Zero PII · 60s Ephemeral Token · Zero DB** |
| **User Experience (UX)** | Frustrating *(15 to 30s)* | Passive / puzzle fallback | **Natural (~3s, no visual riddles)** |
| **Inclusion & Accessibility** | Excludes blind users | Depends on browser heuristics | **Tremor support tested + Haptics roadmap** |
| **Integration** | External SDK | External script | **Drop-in `<signum-verify>` (2 lines of HTML)** |

---

## 7. Drop-in Web Component, Inclusion & Extensibility

### 2-Line Drop-in Embed (`<signum-verify>`)
[`public/signum-widget.js`](public/signum-widget.js) ships an encapsulated **Shadow DOM** Web Component with native `ElementInternals` form association (`FormData`, see [`public/embed-demo.html`](public/embed-demo.html)):

```html
<script type="module" src="https://signum.caruntudana.workers.dev/signum-widget.js"></script>
<signum-verify theme="light" name="signum-pohi-token"></signum-verify>
```

### Motor Inclusion (Validated in Unit Tests)
- [`test-biometrics.js`](test-biometrics.js) explicitly includes a **Senior with Physiological Tremor (`senior_tremor`, 5 to 12 Hz, e.g. aging / Parkinson's)** profile that passes with **`HUMAN` (~85 to 88/100)**.
- Biological low-frequency tremor preserves Fitts deceleration, inertia, and reflex response, making it clearly distinguishable from uniform synthetic bot noise. A **`RETRY`** verdict also prevents false lockouts on borderline attempts.

### Roadmap for 2080
- **Accessibility for Blind Users (Directional Haptics):** Because SIGNUM verifies motor reflex rather than eyesight, mobile devices can guide a user's finger toward each node using progressive sonar-style vibrations (`navigator.vibrate` + `aria-live`) and tactile shift cues while preserving full anti-bot security.
- **2080 Scaling:** Native extension to **XR / VR / AR controllers** and globally distributed anti-replay storage on **Cloudflare KV**.

---

## 8. Live AI Attack Simulator & X-Ray Console

The app includes a discreet **Demo & Bot Testing** bar synced in real time (`BroadcastChannel` + `?view=xray`) to the forensic X-Ray console:
- **Gemini Vision Agent (Live):** captures real canvas screenshots and calls Gemini Vision via `POST /api/llm-attack` to locate and re-acquire the shifted dot, naturally getting blocked by **`artificial freeze`**.
- **Bot Levels 1 to 3** ([`public/src/bot-attacker.js`](public/src/bot-attacker.js)): deterministic linear bot, noisy + `sleep(200ms)` bot, and adversarial smooth Bezier bot.
- **X-Ray Console:** live Speed Map / Pressure / Pass 1 vs. 2 overlay, **Log-Log Two-Thirds Power Law** regression plot, 6 biometric meters, and JSON telemetry export.

---

## 9. Running Locally & Testing

### Prerequisites
- **Node.js `>= 20`** *(CI/CD uses Node 22 + Wrangler v4)*
- **npm**

### Local Setup (All 4 Cloudflare Workers Microservices)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/mihneapopesq/SIGNUM.git
   cd SIGNUM
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. *(Optional, only needed for live **Gemini Vision Agent** attacks)* **Add your API key to `.dev.vars`:**
   ```bash
   echo 'GEMINI_API_KEY=your_gemini_api_key' > .dev.vars
   ```
   *(Without an API key, all 4 microservices and local Bot Levels 1 to 3 work out of the box, and Gemini Vision gracefully uses a simulated fallback.)*

4. **Start the local Cloudflare Workers runtime (`wrangler@4 dev`):**
   ```bash
   npm run dev
   ```
   This starts **API Gateway (`signum`) + `challenge` + `biometrics` + `token`** simultaneously with local **Service Bindings**, mirroring production.

5. **Open in your browser:**
   - Client Login & Verification: `http://localhost:8787`
   - Live X-Ray Console (split-screen): `http://localhost:8787/?view=xray`
   - Drop-in `<signum-verify>` Embed Demo: `http://localhost:8787/embed-demo.html`

### Run Biometrics Unit Tests
Validates all human profiles (Wacom stylus, laptop mouse, **senior with physiological tremor**, fast mobile touch) against Bot Levels 1, 2, and 3:
```bash
npm test
```

### Production CI/CD
Every push to `main` triggers [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), deploying the 3 downstream microservices followed by the `signum` API Gateway and static assets to https://signum.caruntudana.workers.dev.
