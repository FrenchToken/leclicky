# Quickstart Web Example

Minimal, zero-bundler example showing how to plug **LeClicky** (`@leclicky/server` + `@leclicky/web`) into any web application.

## What it demonstrates

- **Server (`server.mjs`)**: wires `createLeClickyRuntime()` with three drop-in Web API route handlers:
  - `POST /api/realtime/session` — mints an ephemeral OpenAI GPT Realtime WebRTC session (`OPENAI_API_KEY`)
  - `GET /api/leclicky/models` — reports live readiness for OpenAI, Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`), and local Ollama/vLLM
  - `POST /api/leclicky/run` — dispatches prompts to your selected background agent
- **Client (`index.html` + `app.js`)**:
  - Mounts the voice + overlay HUD via `mountWebGuide({ sessionEndpoint: '/api/realtime/session', ... })`
  - Targets UI elements deterministically with `data-guide-id`
  - Redacts sensitive inputs automatically with `data-guide-private`
  - Pushes zero-latency page memory via `updatePageContext()`
  - Includes an offline **Preview Overlay** button so you can verify hand-drawn SVG highlights even before adding an API key
  - Includes a 1-click **Preview Camera AR (30 fps)** toggle showcasing `VideoAR` + `MultiObjectTracker` on either a real webcam (`getUserMedia`) or an animated synthetic outdoor scene (no API key required)

## Run locally

From the repository root:

```sh
pnpm install
pnpm build:sdk
pnpm start:quickstart
```

Then open `http://127.0.0.1:4390`.
