<div align="center">

# LeClicky: Just Talk. It Sees, Draws Live, and Acts.

**Open-source (MIT) voice + vision assistant & TypeScript SDK for any Web App, 30 fps Live Camera AR, and macOS Desktop. Direct live voice by default, with optional wake-word standby.**

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)
[![Node.js 22.12+](https://img.shields.io/badge/Node.js-22.12%2B-339933.svg)](https://nodejs.org/en/download)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](tsconfig.base.json)

[5-Minute Integration Guide](docs/INTEGRATION.md) · [Draw While Speaking](docs/INTEGRATION.md#12-synchronized-draw-while-speaking-voicedrawchoreographer-and-explain_and_draw) · [3-Tier Brain](docs/INTEGRATION.md#7-3-tier-brain-router-createtierrouter) · [Live Camera AR](docs/INTEGRATION.md#8-live-camera-ar-videoar-and-userdraw) · [Web Quickstart](examples/quickstart-web/) · [Security](SECURITY.md)

</div>

<p align="center">
  <img src="docs/media/hero-overlay.png" alt="LeClicky HUD and hand-drawn SVG overlay circling a UI element in a web app" width="100%" />
  <br />
  <em>LeClicky HUD and hand-drawn SVG overlay circling a UI element in a web app (optional <code>Hey LeClicky</code> wake-word standby badge shown; direct hands-free voice works with no wake word).</em>
</p>

Voice assistants only talk, and many force you to start every sentence with a robotic wake word. **LeClicky** is an **open-source (MIT) voice + vision assistant & TypeScript SDK** you can talk to directly: it sees your screen *and* the real world, draws hand-drawn circles, cross-element arrows, and whiteboards **in real-time lockstep as it speaks**, and runs deep coding agents in the background without ever blocking your voice.

Inspired by **[farzaa/clicky](https://github.com/farzaa/clicky)** (the open-source project that HeyClicky grew out of) and built as a personal MIT open-source project.

---

## Three Breakthroughs Built In

- **Synchronized Draw-While-Speaking (`VoiceDrawChoreographer` + `explain_and_draw`):** Every pen stroke (circles, underlines, cross-element curved arrows, and whiteboard `sketch_beat` cards) traces live with a glowing pen-tip cursor **in lockstep with the voice** on each `cueWord` (NOT drawing first then talking, and NOT talking first then drawing). Lookahead audio prefetch keeps beats gapless, browser `speechSynthesis` works offline with zero API key, and tap/click-to-interrupt (`stop()`) freezes the pen in `<50 ms` during local TTS playback (the microphone track pauses during local playback for echo safety).
- **Zero-Filler Realtime (`silentToolFirst`):** Kills GPT Realtime's *"Sure, let me check that for you!"* chatter structurally. Phase 1 probes tools silently (`output_modalities: ['text']`), a filler-audio guard suppresses any premature audio preamble, and Phase 2 speaks only the grounded answer or synchronized `explain_and_draw` beats (on by default in `mountWebGuide`).
- **Just Talk: Direct Live Voice (Wake Word Optional):** Start talking naturally over sub-300 ms WebRTC in any Web App or Live Camera AR (or press **`Control+Alt+Space`** on the native macOS desktop overlay), with no *"Hey …"* trigger needed. Want zero-cost always-listening standby on browser/PWA surfaces? Opt-in **`WakeWordListener`** (`wakeWord: true`, customizable `phrases`) uses the browser's built-in `SpeechRecognition` API (**zero OpenAI/LeClicky API cost while waiting**; depending on the browser/OS, the browser's own speech engine may process audio on-device or via the browser vendor's speech service, so disclose microphone usage before enabling), with automatic pause/resume during WebRTC voice calls.

---

## Three Surfaces, One SDK

- **Web App & iOS PWA (DOM):** Zero-latency DOM targeting (`data-guide-id`), automatic `data-guide-private` redaction, synchronized Draw-While-Speaking, live Whiteboard, `UserDraw` semantic lasso, and `updatePageContext()` app memory.
- **Live Camera AR (Real World / Outdoors):** Point a phone or webcam at any physical object outdoors: Tier 2 VLM locates it once, and the on-device 30 fps `MultiObjectTracker` + `VideoSceneFence` (`VideoAR`) keeps hand-drawn circles locked as you move.
- **macOS Desktop (Pure Vision, No DOM):** Transparent click-through Electron overlay (trigger Talk anytime with the global hotkey **`Control+Alt+Space`**) that sees raw pixels and draws directly over native apps, terminals, Figma, or IDEs (uses its own desktop vision/voice profile: `openai` / `anthropic` / `local`).

<p align="center">
  <img src="docs/media/camera-ar.png" alt="LeClicky Live Camera AR circling and tracking a real-world object outdoors at 30 fps" width="100%" />
</p>

---

## How the 3-Tier Brain Works

<p align="center">
  <img src="docs/media/architecture.svg" alt="LeClicky 3-Tier Brain architecture: 3 surfaces connected to Tier 1 GPT Realtime Voice with direct live speech and Zero-Filler Draw-While-Speaking, Tier 2 VLM Vision plus 30 fps tracker, and Tier 3 async Deep and Coding Agents" width="100%" />
</p>

Every turn flows through three specialized layers so voice never stutters, visual marks stay locked, and heavy work never blocks you:

| Tier | Latency | Role | Engine & Auth |
| --- | --- | --- | --- |
| **Tier 1: Voice & Reflexes** | `<300 ms` | Direct live WebRTC voice, just talk (`Control+Alt+Space` on macOS desktop; optional browser/PWA `WakeWordListener`), zero-filler tool calls (`silentToolFirst`), instant DOM highlights & synchronized `explain_and_draw` | **OpenAI GPT Realtime** (`gpt-realtime-2.1`) · `OPENAI_API_KEY` |
| **Tier 2: Visual Grounding** | `~1–2 s` + `30 fps` track | High-detail bounding boxes (`roi`) for Camera AR, `UserDraw` lasso & no-DOM desktop → handed to on-device `MultiObjectTracker` | **OpenAI VLM** (`gpt-6.2-sol` in SDK, same `OPENAI_API_KEY`; desktop also supports `gpt-4o`, Anthropic Claude, or local `Qwen3-VL`) |
| **Tier 3: Deep & Coding Agents** | Async background | Long reasoning, code edits & research in `@leclicky/server`, Browser Demo & Web Quickstart; never blocks voice or camera; auto-drops stale jobs | **Claude Code** (`claude auth login`), **Codex** (`codex login`), **Antigravity** (`agy`), **OpenAI Responses**, or **Local Ollama / vLLM** |

> **One key, zero lock-in:** A single **`OPENAI_API_KEY`** powers **both Tier 1 (Voice) and Tier 2 (VLM Vision)**. **Tier 3** (`--agent`: `claude-code`, `codex`, `antigravity`, `openai`, or `local`) plugs straight into your existing CLI login (or local **Ollama / vLLM**) with **zero extra API key** for `@leclicky/server`, the Browser Demo, and Web Quickstart. The standalone Electron desktop app uses its own desktop vision/voice profile (`openai` / `anthropic` / `local`).
>
> Credentials entered during setup are masked and saved outside Git with `0600` permissions in `~/.leclicky/.env` (override with `LECLICKY_HOME`).

---

## Quick Start

### Option A: Offline Quickstart, Browser Demo & macOS Desktop Overlay (3 Steps)

Requires **Node.js 22.12+** (Node 24 recommended). No global `pnpm` required: `./install.sh` bootstraps `pnpm@10.14.0` locally inside this checkout.

```sh
# 1. Clone and launch the offline Web SDK quickstart right away (no OPENAI_API_KEY, no global pnpm)
#    Includes Draw-While-Speaking, 30 fps Camera AR & optional browser wake word
git clone https://github.com/FrenchToken/leclicky.git && cd leclicky
./install.sh --quickstart
# -> http://127.0.0.1:4390 (once built, re-run anytime with: node examples/quickstart-web/server.mjs)

# 2. Run guided setup for live Voice, Browser Demo, or macOS Desktop overlay (or double-click Install.command)
#    In the macOS desktop overlay, trigger Talk with the global hotkey: Control+Alt+Space
./install.sh

# 3. Inspect detected Tier 1 / Tier 2 / Tier 3 providers (read-only)
./install.sh --check
```

Scripted setup & model inspection:

```sh
./install.sh --reconfigure                        # reopen guided setup (or: pnpm run setup)
./install.sh --mode demo --agent claude-code --no-launch   # Tier 3 --agent applies to @leclicky/server, Browser Demo & Web Quickstart
pnpm models:status                                # inspect ready Tier 3 & local models
```

---

### Option B: Drop LeClicky Into Any Web App

> **Installing from a source checkout (before npm publish `v0.1.0`):** clone & build via `./install.sh --quickstart` (or `pnpm build:sdk`), then add `file:../leclicky/packages/*` with `pnpm.dependenciesMeta.*.injected: true` (or `workspace:*` in a pnpm monorepo). See **[Section 1 of docs/INTEGRATION.md](docs/INTEGRATION.md#1-install-the-sdk)** for the exact copy-paste `package.json`.

**1. Backend** (`@leclicky/server`: Next.js App Router, Express, Remix, or Node HTTP):

```ts
import { createLeClickyRuntime, createRealtimeSessionHandler } from '@leclicky/server';

const runtime = createLeClickyRuntime();
export const POST = createRealtimeSessionHandler(runtime); // mints ephemeral WebRTC token
```

**2. Frontend** (`@leclicky/web`: zero Electron dependencies):

```ts
import { mountWebGuide } from '@leclicky/web';

const leclicky = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  silentToolFirst: true, // zero-filler Realtime: run tools silently, then speak/draw grounded result
  mode: 'hands-free',    // just talk directly ('hands-free') or tap-to-talk ('toggle')
  // wakeWord: true,     // optional: browser/PWA SpeechRecognition standby (0 API cost while waiting)
});

// Push zero-latency app state silently into the active voice session
leclicky.updatePageContext('Invoice #1042: Overdue ($4,200)', 'invoice');
```

**3. Target & redact DOM elements**:

```html
<button data-guide-id="deploy-btn">Deploy</button>
<div data-guide-private>Secret API token (never captured)</div>
```

Full Next.js, Vite/React, Express, **Wake-Word (`WakeWordListener`)**, **Zero-Filler (`silentToolFirst`)**, **Draw-While-Speaking (`VoiceDrawChoreographer` + `explain_and_draw`)**, **Live Camera AR (`VideoAR`)**, **3-Tier Router (`createTierRouter`)**, `UserDraw`, pure-vision desktop, and `LeClickyHostAdapter` recipes live in **[docs/INTEGRATION.md](docs/INTEGRATION.md)** and **[examples/quickstart-web/](examples/quickstart-web/)**.

---

## Packages

| Package | Role |
| --- | --- |
| [`@leclicky/core`](packages/core) | Shared contracts, SVG overlay geometry, tweening, policy, and 3-tier multimodal types |
| [`@leclicky/web`](packages/web) | Drop-in browser & iOS PWA SDK: direct Realtime WebRTC voice (`silentToolFirst`), `VoiceDrawChoreographer` (`explain_and_draw`), optional `WakeWordListener`, DOM snapshot & redaction, SVG overlay, Whiteboard, `UserDraw`, `VideoAR` + 30 fps `MultiObjectTracker` |
| [`@leclicky/server`](packages/server) | Ephemeral Realtime session minting, iOS-safe TTS, 3-tier router (`createTierRouter`), and unified agent providers (`Claude Code`, `Codex`, `Antigravity`, `OpenAI`, `Ollama / vLLM`) |
| [`@leclicky/desktop`](apps/desktop) | Click-through Electron desktop overlay + local browser demo (`pnpm start:desktop` / `pnpm start:demo`) |

---

## Development

```sh
pnpm install --frozen-lockfile
pnpm build:sdk
pnpm typecheck
pnpm test:sdk
node --test scripts/setup.test.mjs examples/quickstart-web/server.test.mjs
node scripts/check-release-files.mjs
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for workspace layout, mock-mode testing (`VOICE_PROVIDER=mock`), and good-first-issue areas.

---

## Inspiration & Credits

- **[farzaa/clicky](https://github.com/farzaa/clicky)** (MIT, by Farza Majeed): the original open-source project that HeyClicky grew out of, which popularized the idea of a screen-aware AI companion that talks and points directly at what you are looking at. LeClicky is an independent TypeScript implementation (Web/PWA DOM SDK, 30 fps Live Camera AR, and Electron desktop overlay) written from scratch with no code copied from the Swift repo.

---

## Docs, Citation & License

- **Integration Guide**: [docs/INTEGRATION.md](docs/INTEGRATION.md)
- **Web, Draw-While-Speaking & Camera AR Quickstart**: [examples/quickstart-web/](examples/quickstart-web/)
- **Contributing**: [CONTRIBUTING.md](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
- **Security**: [SECURITY.md](SECURITY.md)
- **Citation**: If you use LeClicky in a paper, talk, or demo, please credit FrenchToken and cite [CITATION.cff](CITATION.cff).
- **License**: [MIT](LICENSE)

---

## AI Transparency

LeClicky is built in symbiosis with AI coding agents (Claude Code, Codex, and Gemini 4 Neon). I own the architecture, runtime boundaries, and integration decisions; agents accelerate implementation, test coverage, and cross-platform packaging. Every latency and test figure is measured directly from CI and local runs.
