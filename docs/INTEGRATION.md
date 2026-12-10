# Integrating LeClicky in 5 Minutes

Drop **LeClicky** — an open-source (MIT) voice + vision assistant & TypeScript SDK (`@leclicky/core`, `@leclicky/web`, `@leclicky/server`) — into **any web app or iOS PWA**, **any live camera (AR outdoors)**, or **macOS desktop apps** (pure-vision Electron overlay).

- **Surface 1 — Web App & iOS PWA (`@leclicky/web`):** Zero Electron dependencies. Just talk directly over live WebRTC (with optional browser/PWA `WakeWordListener` standby), captures live DOM + optional viewport screenshots, runs zero-filler Realtime tool calls (`silentToolFirst`), draws SVG circles/cross-element arrows/whiteboards **in real-time lockstep as it speaks** (`VoiceDrawChoreographer` + `explain_and_draw`), and supports `UserDraw` lasso.
- **Surface 2 — Live Camera AR (`@leclicky/web/video-ar`):** Point a phone or webcam at physical objects outdoors. Tier 2 VLM locates objects once (`roi`), while the on-device 30 fps `MultiObjectTracker` + `VideoSceneFence` keeps hand-drawn circles locked across handheld motion.
- **Surface 3 — Desktop Pure Vision (`apps/desktop`):** Transparent click-through Electron overlay triggered with the global hotkey **`Control+Alt+Space`** for any native window with no DOM access (uses its own desktop vision/voice profile: `openai` / `anthropic` / `local`).
- **3-Tier Brain (`@leclicky/server`):** One `OPENAI_API_KEY` powers **Tier 1 (Voice, GPT Realtime `<300 ms`)** and **Tier 2 (Visual Grounding, OpenAI VLM `~1–2 s`)**; **Tier 3 (Deep & Coding Agents, `--agent`: `claude-code` / `codex` / `antigravity` / `openai` / `local`)** powers `@leclicky/server`, the Browser Demo, and Web Quickstart using your existing CLI logins or local **Ollama & vLLM** with zero extra API key.

> Want a runnable reference first? Run `./install.sh --quickstart` (works with Node.js only — no global `pnpm` and no `OPENAI_API_KEY` required; once built, re-run anytime with `node examples/quickstart-web/server.mjs`). It opens `http://127.0.0.1:4390` with offline **Demo: Draw While Speaking**, **Optional Wake Word**, **Preview Overlay**, and 1-click **Preview Camera AR (30 fps)** — or browse [`examples/quickstart-web/`](../examples/quickstart-web/).

---

## 1. Install the SDK

### From a Source Checkout (Recommended Before npm Publish `v0.1.0`)

1. Clone and build the SDK packages:

```sh
git clone <leclicky-repo-url> leclicky && cd leclicky
./install.sh --quickstart   # or: pnpm install --frozen-lockfile && pnpm build:sdk
```

2. Reference the built local packages from your external app's `package.json` using `file:../leclicky/packages/*` with pnpm's `injected: true` (so local dist exports and peer dependencies resolve cleanly; inside a pnpm monorepo you can use `"workspace:*"` instead):

```json
{
  "dependencies": {
    "@leclicky/core": "file:../leclicky/packages/core",
    "@leclicky/web": "file:../leclicky/packages/web",
    "@leclicky/server": "file:../leclicky/packages/server"
  },
  "pnpm": {
    "dependenciesMeta": {
      "@leclicky/core": { "injected": true },
      "@leclicky/web": { "injected": true },
      "@leclicky/server": { "injected": true }
    }
  }
}
```

Then run `pnpm install` in your app.

### After npm Publish (`v0.1.0`)

Once `@leclicky/core`, `@leclicky/web`, and `@leclicky/server` `v0.1.0` are published to npm:

```sh
pnpm add @leclicky/core @leclicky/web @leclicky/server
```

Make sure `OPENAI_API_KEY` is set in your server environment (or saved via `./install.sh` in `~/.leclicky/.env`). That single key powers **both Tier 1 (Voice) and Tier 2 (VLM Vision)**; Tier 3 coding/reasoning agents reuse your local CLI logins (`claude auth login`, `codex login`, `agy`) or local Ollama/vLLM.

---

## 2. Wire Your Backend Routes

`@leclicky/server` ships Web Standard `Request -> Response` handlers that drop directly into **Next.js App Router**, **Remix**, **Hono**, **Cloudflare/Node servers**, or **Express**.

### Next.js App Router

Create a shared runtime singleton (`lib/leclicky.ts`):

```ts
import { createLeClickyRuntime } from '@leclicky/server';

export const leclicky = createLeClickyRuntime({
  // Omit defaultModelProvider to inherit LECLICKY_MODEL_PROVIDER / ~/.leclicky/config.json from ./install.sh
  // Optional explicit override: defaultModelProvider: 'claude-code' | 'codex' | 'antigravity' | 'openai' | 'local'
  defaultLanguage: 'en', // 'en' | 'fr' | 'tr'
});
```

Expose the ephemeral Realtime session endpoint (`app/api/realtime/session/route.ts`):

```ts
import { createRealtimeSessionHandler } from '@leclicky/server';
import { leclicky } from '@/lib/leclicky';

export const POST = createRealtimeSessionHandler(leclicky, {
  authorize: async (req) => {
    // Replace with your app's session/auth check before deploying beyond localhost
    const origin = req.headers.get('origin');
    if (origin && !origin.startsWith('http://localhost') && !origin.startsWith('https://your-app.com')) {
      return { allowed: false, status: 403, error: 'Forbidden origin' };
    }
    return { allowed: true };
  },
  resolveSession: async (_req, body) => ({
    session: {
      voice: typeof body.voice === 'string' ? body.voice : 'marin',
    },
  }),
});
```

Optionally expose the unified Tier 3 model router (`app/api/leclicky/run/route.ts`), Tier 2 visual explainer (`app/api/leclicky/visual/route.ts`), and iOS-safe TTS (`app/api/voice/speak/route.ts`):

```ts
// app/api/leclicky/run/route.ts
import { createRunModelHandler } from '@leclicky/server';
import { leclicky } from '@/lib/leclicky';

export const POST = createRunModelHandler(leclicky);
```

```ts
// app/api/leclicky/visual/route.ts
import { createVisualExplainerHandler } from '@leclicky/server';
import { leclicky } from '@/lib/leclicky';

export const POST = createVisualExplainerHandler(leclicky, {
  provider: 'openai', // 'antigravity' | 'openai' | 'local'
});
```

```ts
// app/api/voice/speak/route.ts
import { createSpeakHandler } from '@leclicky/server';
import { leclicky } from '@/lib/leclicky';

export const { GET, POST } = createSpeakHandler(leclicky);
```

### Express / Node HTTP

Wrap any `@leclicky/server` handler with Node's Fetch API:

```ts
import express from 'express';
import { createLeClickyRuntime, createRealtimeSessionHandler } from '@leclicky/server';

const app = express();
app.use(express.json());

const runtime = createLeClickyRuntime();
const sessionHandler = createRealtimeSessionHandler(runtime);

app.post('/api/realtime/session', async (req, res) => {
  const webReq = new Request(`http://${req.headers.host}${req.originalUrl}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req.body ?? {}),
  });
  const webRes = await sessionHandler(webReq);
  res.status(webRes.status);
  webRes.headers.forEach((v, k) => res.setHeader(k, v));
  res.send(await webRes.text());
});
```

---

## 3. Mount LeClicky on the Frontend

### Vite / React or Next.js Client Component

```tsx
'use client';

import { useEffect, useRef } from 'react';
import { mountWebGuide, type MountedWebGuide } from '@leclicky/web';

export function LeClickyProvider({ route }: { route: string }) {
  const guideRef = useRef<MountedWebGuide | null>(null);

  useEffect(() => {
    const mounted = mountWebGuide({
      sessionEndpoint: '/api/realtime/session',
      visualEndpoint: '/api/leclicky/visual',
      speakEndpoint: '/api/voice/speak', // powers audio-locked explain_and_draw choreography
      silentToolFirst: true,             // default true: eliminates "Sure, let me check" filler
      mode: 'hands-free',                // just talk directly ('hands-free') or tap-to-talk ('toggle')
      // wakeWord: true,                 // optional: browser/PWA SpeechRecognition standby (0 API cost while waiting)
      voice: 'marin',
      enableVisualCapture: true,
      getRoute: () => window.location.pathname,
      onNavigate: (tab) => {
        window.history.pushState({}, '', tab);
        return true;
      },
    });

    guideRef.current = mounted;
    return () => {
      mounted.destroy();
      guideRef.current = null;
    };
  }, []);

  useEffect(() => {
    guideRef.current?.notifyRouteChange(route);
  }, [route]);

  return null;
}
```

> **Building your own trigger or Spotlight bar?** Pass `headlessDock: true` and `onCaption: (text, tone) => ...` to `mountWebGuide`, then drive the session with `mounted.toggleVoice()`, `mounted.sendText(...)`, and `mounted.getState()`.

---

## 4. DOM Targeting & Automatic Privacy Redaction

`@leclicky/web` automatically discovers visible interactive elements, headings, metrics, and navigation chrome (assigning collision-free `data-oc-ref` IDs on the fly). For rock-solid targeting across copy changes or translations, add `data-guide-id`:

```html
<!-- Explicit stable targets -->
<button data-guide-id="deploy-release">Deploy to Production</button>
<div data-guide-id="mrr-card" data-guide-card>
  <span>Monthly Revenue</span>
  <strong data-value>$42,800</strong>
</div>

<!-- Automatic privacy redaction (never sent to any model) -->
<section data-guide-private>
  <p>API Secret: sk-live-...</p>
</section>

<!-- Opt-in readable input value (all other input values stay redacted by default) -->
<input name="search" data-guide-readable placeholder="Filter invoices..." />
```

**Built-in redaction rules (`isPrivateOrSensitive`):**
- Any node or ancestor with `data-guide-private` or `data-sensitive` is stripped from both element indexes and `extractCleanHtml()`.
- Password/hidden inputs, credit card / OTP `autocomplete` fields, and inputs whose `name` or `id` matches sensitive patterns (`pass`, `token`, `secret`, `cvv`, `iban`, `ssn`, etc.) are never captured.
- All LeClicky overlay and HUD nodes (`[data-openclicky-ui]`) are ignored automatically.

---

## 5. Zero-Latency App Memory (`updatePageContext`)

Whenever the user opens a document, switches a filter, or loads domain state, push a compact summary straight into the open WebRTC session so LeClicky answers immediately with **zero tool round-trip delay**:

```ts
// Silent injection: updates model memory without triggering speech
mounted.updatePageContext(
  `Active Invoice #1042 | Customer: Acme Corp | Status: Overdue ($4,200) | Due: 2026-12-01`,
  'invoice-detail',
);
```

Duplicate payloads with the same label and content are deduplicated automatically.

---

## 6. Pure-Vision Mode (No DOM)

### Inside Web Apps (`<canvas>`, WebGL, embedded PDFs, iframes)
Keep `enableVisualCapture: true` (the default in `mountWebGuide`). LeClicky pairs DOM geometry with lightweight viewport JPEGs (`captureViewportJpeg`) so the model can still see charts, canvases, and non-DOM content.

### Across Any Native Desktop App (Electron Overlay)
When there is no DOM at all (Figma, terminal, IDE, native macOS apps), run the desktop overlay and trigger Talk anytime with the global hotkey **`Control+Alt+Space`**:

```sh
./install.sh          # guided setup (or, once built: pnpm start:desktop)
# Press Control+Alt+Space on macOS to trigger Talk over any native window
```

The standalone Electron desktop app captures the active display, grounds elements via its own desktop vision/voice profile in `apps/desktop/openclicky.config.json` (`openai`, `anthropic`, `mixed`, `local-vllm`, or `mock-e2e`), and draws click-through SVG annotations directly over native windows. *(Note: optional browser `SpeechRecognition` wake-word standby applies to browser/PWA surfaces, and Tier 3 `--agent` applies to `@leclicky/server`, Browser Demo, and Web Quickstart.)*

---

## 7. 3-Tier Brain Router (`createTierRouter`)

`@leclicky/server` ships a typed 3-tier router (`'realtime' | 'vlm' | 'deep'`) so every tool runs on the right latency/intelligence budget without blocking live speech:

- **`'realtime'` (Tier 1, `<300 ms`):** Host-side instant reflex tools (DOM highlights, navigation, state lookups). Never allowed to block on an LLM call.
- **`'vlm'` (Tier 2, `~1–2 s`):** High-detail visual grounding (`openai` `gpt-6.2-sol` via `OPENAI_VLM_MODEL`, strict JSON schema, `store: false`) for Camera AR bounding boxes (`roi`) and pixel-only screens. Uses the same `OPENAI_API_KEY` as Tier 1.
- **`'deep'` (Tier 3, async background):** Long coding/reasoning jobs in `@leclicky/server`, Browser Demo, and Web Quickstart routed to `config.defaultModelProvider` (`--agent`: **Claude Code**, **Codex**, **Antigravity**, **OpenAI Responses**, or **Local Ollama / vLLM** — or the automatic fallback chain when set to `'auto'`). The standalone Electron desktop app uses its own desktop vision/voice profile (`openai` / `anthropic` / `local`).

```ts
import {
  createLeClickyRuntime,
  createTierRouter,
  defineTierTool,
} from '@leclicky/server';

type AppCtx = { userId: string };

// Inherits the saved Tier 3 provider (LECLICKY_MODEL_PROVIDER / ~/.leclicky/config.json) by default.
// Pass { defaultModelProvider: 'codex' | 'claude-code' | 'antigravity' | 'openai' | 'local' } to override.
const runtime = createLeClickyRuntime();

const router = createTierRouter({
  runtime,
  onTelemetry: (e) => console.log(`[${e.tier}] ${e.toolName} via ${e.provider} (${Math.round(e.durationMs)}ms)`),
  tools: {
    // Tier 1 — instant host reflex (<300 ms)
    highlight_nav: defineTierTool<AppCtx, { targetId: string }, { ok: boolean }>({
      tier: 'realtime',
      args: { parse: (v) => v as { targetId: string } },
      output: { parse: (v) => v as { ok: boolean } },
      authorize: () => true,
      execute: (_ctx, args) => ({ ok: Boolean(args.targetId) }),
    }),

    // Tier 2 — visual grounding (~1-2 s, same OPENAI_API_KEY)
    locate_object: defineTierTool<AppCtx, { query: string; frameDataUrl: string }, { roiJson: string }>({
      tier: 'vlm',
      args: { parse: (v) => v as { query: string; frameDataUrl: string } },
      output: { parse: (v) => v as { roiJson: string } },
      authorize: () => true,
      execute: async (_ctx, args, runModel) => {
        const res = await runModel({
          prompt: `Locate "${args.query}" and return normalized { x, y, width, height } in 0..1.`,
          images: [{ dataUrl: args.frameDataUrl }],
          jsonSchema: {
            name: 'object_roi',
            schema: {
              type: 'object',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
              },
              required: ['x', 'y', 'width', 'height'],
              additionalProperties: false,
            },
          },
        });
        return { roiJson: res.text };
      },
    }),

    // Tier 3 — async deep / coding agent (Claude Code, Codex, Antigravity, OpenAI, or Ollama)
    audit_code: defineTierTool<AppCtx, { prompt: string }, { summary: string; provider: string }>({
      tier: 'deep',
      args: { parse: (v) => v as { prompt: string } },
      output: { parse: (v) => v as { summary: string; provider: string } },
      authorize: () => true,
      execute: async (_ctx, args, runModel) => {
        const res = await runModel({ prompt: args.prompt, depth: 'deep' });
        return { summary: res.text, provider: res.provider };
      },
    }),
  },
});

// Dispatch any registered tier tool safely on the server
const located = await router.dispatch('locate_object', { userId: 'u1' }, {
  query: 'silver pressure valve',
  frameDataUrl: 'data:image/jpeg;base64,...',
});
```

---

## 8. Live Camera AR (`VideoAR`) and `UserDraw`

### Point at Real-World Objects Outdoors (`VideoAR` + `MultiObjectTracker`)

Point a phone rear camera (`facingMode: 'environment'`) or webcam at any physical scene outdoors. **Tier 2 VLM** locates the object once (~1–2 s) and returns a normalized `roi`; **`VideoAR`** hands that `roi` to the on-device **30 fps `MultiObjectTracker`** (2D translation + scale ZNCC patch tracker) while **`VideoSceneFence`** drops stale locates automatically if the camera turns away before the VLM replies:

```ts
import { VideoAR } from '@leclicky/web/video-ar';

const video = document.querySelector<HTMLVideoElement>('#camera')!;
const overlayCanvas = document.querySelector<HTMLCanvasElement>('#ar-layer')!;

// 1. Open the rear phone camera (or default webcam on desktop)
const stream = await navigator.mediaDevices.getUserMedia({
  video: { facingMode: 'environment' },
  audio: false,
});
video.srcObject = stream;
await video.play();

// 2. Attach VideoAR with the on-device 30 fps MultiObjectTracker
const ar = new VideoAR(video, overlayCanvas, {
  tracking: true,
  trackingIntervalMs: 33, // ~30 fps on-device lock across handheld motion
  onTrackLost: (index) => console.log(`Mark ${index} left the frame`),
});

// 3. Capture anchor frame -> locate once via Tier 2 VLM -> lock circle at 30 fps
async function circleRealObject(query: string) {
  const frame = ar.captureScene(video);
  if (!frame) return;

  ar.beginLocate(frame); // VideoSceneFence guards against stale VLM results
  try {
    // Call your Tier 2 VLM endpoint (see Section 7) to get normalized 0..1 roi
    const roi = await locateViaTier2Vlm(video, query);
    // e.g. { x: 0.36, y: 0.38, width: 0.22, height: 0.20 }

    if (ar.canApplyLocate(frame)) {
      ar.setMarks(
        [
          {
            kind: 'circle',
            roi,
            label: 'Pressure valve',
            step: 1,
            accent: 'primary',
          },
        ],
        frame,
      );
    }
  } finally {
    ar.finishLocate(frame);
  }
}
```

Once `ar.setMarks(...)` anchors the mark, `MultiObjectTracker` updates its position and scale locally at ~30 fps with **zero extra VLM calls** until the object leaves the frame or the scene changes.

### Let Users Circle Anything on Screen (`UserDraw`)

```ts
import { UserDraw, polygonHitsRect, selectionBounds } from '@leclicky/web/user-draw';
import { captureDomSnapshot } from '@leclicky/web';

const canvas = document.querySelector<HTMLCanvasElement>('#draw-layer')!;

const draw = new UserDraw(canvas, (points) => {
  const bounds = selectionBounds(points);
  const snapshot = captureDomSnapshot();
  const hits = snapshot.elements.filter((el) => polygonHitsRect(points, el.rect));
  console.log('User circled:', { bounds, hits });
});

draw.setPenMode(true); // Toggle freehand ink on/off
```

---

## 9. Custom Host Adapters (`LeClickyHostAdapter`)

For deep app integrations (custom auth headers, domain-specific tools, server-side memory briefs, or custom target resolution), pass an `adapter` implementing `LeClickyHostAdapter`:

```ts
import {
  bindGuideSession,
  mountWebGuide,
  type LeClickyHostAdapter,
} from '@leclicky/web';

const controller = new AbortController();

const adapter: LeClickyHostAdapter = {
  binding: bindGuideSession(1, 'user-1', 'thread-1'),
  signal: controller.signal,

  async openSession({ voice, signal }) {
    const res = await fetch('/api/realtime/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice }),
      signal,
    });
    return res.json();
  },

  getRoute: () => window.location.pathname,

  instructions: (snapshot, memoryBrief) =>
    `You are LeClicky inside MyApp (${snapshot.route}).\n${memoryBrief}`,

  async navigate(target) {
    window.history.pushState({}, '', target);
    return true;
  },

  async runTool(name, args) {
    if (name === 'open_ticket') {
      return { ok: true, id: String(args.id ?? '') };
    }
    return null; // Fall back to built-in overlay & DOM tools
  },
};

const mounted = mountWebGuide({ adapter });
```

---

## 10. Optional Wake-Word Standby (`WakeWordListener` and `wakeWord`)

By default, users simply talk directly to LeClicky — no wake word required. If you want zero-cost always-listening standby on **browser and PWA surfaces**, `@leclicky/web` also ships an optional zero-dependency `WakeWordListener` (with customizable `phrases`). `WakeWordListener` uses the browser's built-in `SpeechRecognition` API (zero OpenAI/LeClicky API cost while waiting; depending on the browser/OS, the browser's own speech engine may process audio on-device or via the browser vendor's speech service). Disclose microphone usage before enabling wake-word mode. *(On the native macOS desktop overlay, trigger Talk via the global hotkey **`Control+Alt+Space`**.)*

### Option A — Enable via `mountWebGuide({ wakeWord })`

```ts
import { mountWebGuide } from '@leclicky/web';

const leclicky = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  wakeWord: {
    lang: 'en-US',      // defaults to navigator.language or 'en-US'
    cooldownMs: 1800,   // prevents interim + final double triggers
    // Default EN/FR phonetic variants ("hey leclicky", "hey le clicky", "salut leclicky", "ok leclicky", ...)
  },
});

// Toggle hands-free wake listening at runtime
leclicky.setWakeWordEnabled(true);
```

When the user says `"Hey LeClicky, explain this error"`, `mountWebGuide` automatically pauses `WakeWordListener` (so it never collides with the WebRTC microphone), opens the Realtime session, forwards `"explain this error"` as an inline command, and resumes wake-word listening on disconnect.

### Option B — Standalone `WakeWordListener` and `matchWakeWord`

```ts
import { WakeWordListener, matchWakeWord } from '@leclicky/web/wake-word';

// Pure phonetic matcher (accent/punctuation normalized)
const parsed = matchWakeWord('Hey Le Clicky, why did latency spike?');
// -> { matched: true, phrase: 'hey le clicky', command: 'why did latency spike?' }

if (WakeWordListener.isSupported()) {
  const listener = new WakeWordListener({
    onWake: ({ phrase, command }) => {
      console.log('Triggered by:', phrase, 'Inline command:', command);
    },
    onStateChange: (state) => console.log('Wake state:', state),
  });

  listener.start();
  // Later: listener.pause() / listener.resume() / listener.stop()
}
```

---

## 11. Zero-Filler Realtime (`silentToolFirst`)

Standard OpenAI Realtime voice sessions frequently blurt out stalling filler (*"Sure, let me check that for you!"*, *"Un instant, je regarde ça"*) before firing tool calls. LeClicky eliminates this structurally in two layers:

1. **Two-Phase `silentToolFirst` (enabled by default in `mountWebGuide`):**
   - **Phase 1** sends `response.create` with `output_modalities: ['text']` — making it physically impossible for Realtime to speak filler before calling tools.
   - If Phase 1 emits tool calls, LeClicky executes them silently and triggers **Phase 2** to speak only the grounded result (or hands off straight to `VoiceDrawChoreographer` for `explain_and_draw`).
   - If Phase 1 needs no tools, LeClicky speaks the concise answer via an out-of-band audio turn (`conversation: 'none'`, `output_modalities: ['audio']`).
2. **Filler-Audio Guard + `ZERO_FILLER_PROMPT_RULE`:**
   - Even if `silentToolFirst` is disabled on a raw `WebRealtimeGuide`, arriving `assistant.tool_call` events immediately mute preamble audio, clear the remote output buffer (`output_audio_buffer.clear`), and drop preamble filler text.

```ts
import {
  mountWebGuide,
  WebOverlayEngine,
  WebRealtimeGuide,
  WebWhiteboard,
  ZERO_FILLER_PROMPT_RULE,
} from '@leclicky/web';

// Default in mountWebGuide: silentToolFirst is already true
const leclicky = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  silentToolFirst: true,
});

// Or opt in on raw WebRealtimeGuide (where default is false for legacy compatibility)
const rawGuide = new WebRealtimeGuide({
  overlay: new WebOverlayEngine(),
  whiteboard: new WebWhiteboard(),
  sessionEndpoint: '/api/realtime/session',
  silentToolFirst: true,
  extraInstructions: ZERO_FILLER_PROMPT_RULE,
});
```

---

## 12. Synchronized Draw-While-Speaking (`VoiceDrawChoreographer` and `explain_and_draw`)

Most screen assistants either draw all annotations before speaking or explain everything first and flash a static box afterward. **`VoiceDrawChoreographer`** locks hand-drawn SVG strokes (`stroke-dashoffset`) and a glowing moving pen-tip cursor (`SVGPathElement.getPointAtLength`) directly to the spoken audio duration on each beat's `cueWord`:

- **Audio-duration locked:** Prefetches beat `i+1` from `speakEndpoint` (`/api/voice/speak`) for gapless multi-beat explanations, and falls back to browser `speechSynthesis` (`onboundary`) with zero API key.
- **Instant `<50 ms` tap/click-to-interrupt (`stop()`):** During local TTS playback, the microphone track pauses for echo safety; tapping/clicking stop (calling `stop()`) halts audio and freezes the pen tip immediately while keeping already-drawn marks visible.
- **Supported `ChoreographedDrawAction` kinds:** `circle`, `underline`, `callout`, `spotlight` (single `target`), `arrow` (curved cross-element arrow from `from` → `to`), `sketch_beat` (progressive Whiteboard card), and `clear`.

### Triggering `VoiceDrawChoreographer` Directly in App Code

```ts
import { mountWebGuide, type ChoreographedBeat } from '@leclicky/web';

const leclicky = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  speakEndpoint: '/api/voice/speak', // or pass null + preferSpeechSynthesis: true for 0-key offline mode
});

const beats: ChoreographedBeat[] = [
  {
    say: 'First, error rate spiked to four point eight percent right here.',
    cueWord: 'error rate',
    draw: { kind: 'circle', target: 'metric-errors', label: '4.8% errors', color: 'ember' },
  },
  {
    say: 'That trace points straight to the background worker queue.',
    cueWord: 'worker',
    draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker', label: 'Root cause', color: 'blue' },
  },
  {
    say: 'Click Deployments to roll back to the healthy build.',
    cueWord: 'Deployments',
    draw: { kind: 'underline', target: 'tab-deployments', color: 'teal' },
  },
];

await leclicky.choreographer.play(beats, {
  clearFirst: true,
  lang: 'en-US',
  // preferSpeechSynthesis: true, // uncomment for offline zero-API-key demo mode
});

// Instant <50 ms tap/click-to-interrupt stop (keeps drawn marks on screen):
// leclicky.choreographer.stop();
```

### Automatic Realtime Tool Execution (`explain_and_draw`)

`explain_and_draw` is registered automatically in `WEB_GUIDE_TOOLS`. When GPT Realtime invokes it (silently under `silentToolFirst`), `WebRealtimeGuide` executes the beats through `VoiceDrawChoreographer` and suppresses any duplicate Realtime audio reply:

```json
{
  "title": "Latency Spike Triage",
  "lang": "en-US",
  "beats": [
    {
      "say": "Errors jumped right here after the 14:02 deploy.",
      "cueWord": "Errors",
      "draw": { "kind": "circle", "target": "metric-errors", "label": "Spike", "color": "ember" }
    },
    {
      "say": "Follow the arrow to the exhausted worker pool.",
      "cueWord": "worker",
      "draw": { "kind": "arrow", "from": "metric-errors", "to": "svc-worker", "label": "Pool full" }
    }
  ]
}
```

### Live Realtime Stream Sync (`TranscriptCueWatcher`)

For custom Realtime pipelines where you want visual marks to fire mid-sentence as `response.output_audio_transcript.delta` chunks arrive:

```ts
import { TranscriptCueWatcher } from '@leclicky/web/voice-draw-sync';

const watcher = new TranscriptCueWatcher({
  onTrigger: (item) => console.log('Fire mark now:', item.draw),
});

watcher.enqueue({
  cueWord: 'worker',
  draw: { kind: 'circle', target: 'svc-worker', label: 'Check logs' },
});

// Feed each streaming audio transcript delta from OpenAI Realtime:
watcher.feedDelta('Let us inspect the ');
watcher.feedDelta('worker queue now.'); // triggers onTrigger immediately on "worker"
```

---

## Next Steps

- Run `./install.sh --check` or `pnpm models:status` to inspect detected Tier 1 (Voice), Tier 2 (VLM Vision), and Tier 3 (Deep & Coding Agents) providers (`auto` resolves Tier 3 in order: `antigravity -> openai -> local -> claude-code -> codex`).
- Run `./install.sh --quickstart` (or `node examples/quickstart-web/server.mjs` after building the SDK; browse [`examples/quickstart-web/`](../examples/quickstart-web/)) for a working offline web server with **Demo: Draw While Speaking**, DOM overlay, 30 fps Camera AR preview, and optional wake word — no global `pnpm` or `OPENAI_API_KEY` required.
- Read [SECURITY.md](../SECURITY.md) before exposing `@leclicky/server` endpoints on a public network.
