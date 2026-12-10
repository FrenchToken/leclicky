# Contributing to LeClicky

Thanks for your interest in contributing to **LeClicky** — an open-source (MIT) voice + vision assistant & SDK for web apps, live camera AR outdoors, and click-through desktop overlays.

## Repository Structure

| Path | Description |
| --- | --- |
| `packages/core` | Shared TypeScript contracts, overlay geometry, tweening, policy, and multimodal types (`@leclicky/core`) |
| `packages/web` | Drop-in browser & iOS PWA SDK: direct Realtime WebRTC voice (`silentToolFirst`), `VoiceDrawChoreographer` (`explain_and_draw`), optional `WakeWordListener`, DOM snapshot & redaction, SVG overlay, whiteboard, `UserDraw`, `VideoAR` + 30 fps `MultiObjectTracker` (`@leclicky/web`) |
| `packages/server` | Server runtime, 3-tier router (`createTierRouter`), and Web API handlers for OpenAI Realtime/VLM/TTS and pluggable Tier 3 agents (`@leclicky/server`) |
| `apps/desktop` | Local Electron click-through desktop overlay + browser demo server (`@leclicky/desktop`) |
| `examples/quickstart-web` | Minimal self-contained web DOM overlay + Camera AR quickstart example |
| `scripts/` | Guided setup (`setup.mjs`), launch helpers, and release hygiene checks |

## Development Setup

### Prerequisites

- **Node.js 22.12+** (Node 24 recommended)
- **pnpm 10.14.0** (installed automatically via Corepack or `./install.sh`)

### Install & Build

For a quick offline smoke test with Node.js only (no global `pnpm` and no `OPENAI_API_KEY` required):

```sh
./install.sh --quickstart
# -> http://127.0.0.1:4390 (once built, re-run anytime with: node examples/quickstart-web/server.mjs)
```

For workspace development with `pnpm`:

```sh
pnpm install --frozen-lockfile
pnpm build:sdk
```

To also build the Electron desktop app:

```sh
pnpm build
```

### Run Checks Locally

Run the full local verification suite before opening a PR:

```sh
pnpm build:sdk
pnpm typecheck
pnpm test:sdk
node --test scripts/setup.test.mjs examples/quickstart-web/server.test.mjs
node scripts/check-release-files.mjs
```

To run all package tests including desktop unit tests:

```sh
pnpm test
```

> **Tip:** Automated tests run offline without paid API keys by using mock providers (`VOICE_PROVIDER=mock`). Keep live API keys, recordings, and personal profiles outside Git (stored in `~/.leclicky/.env`).

## Pull Request Guidelines

1. **Keep PRs focused.** One feature, fix, or refactor per PR makes review fast and safe.
2. **Build before testing consumers.** Changes to `@leclicky/core` require `pnpm build:sdk` before typechecking or testing `@leclicky/web`, `@leclicky/server`, or `@leclicky/desktop`.
3. **Add or update tests** for new behavior, bug fixes, or provider adapters.
4. **Never commit secrets or personal data.** `scripts/check-release-files.mjs` and Gitleaks run in CI on every PR.
5. **Update docs when public APIs or CLI flags change** (`README.md` or `docs/INTEGRATION.md`).

## Good First Issue Areas

Looking for a place to start? These areas are well-scoped and high impact:

- **Framework starters**: Minimal integration examples for Next.js App Router, Vite + React, Vue, SvelteKit, or Remix.
- **Tier 3 background agent providers**: Adapters and status checks for additional local or CLI agents in `packages/server/src/providers/` and `tier-router.ts`.
- **Live Camera AR & tracking**: Tracking accuracy, outdoor lighting resilience, and mark styles in `packages/web/src/video-ar.ts` and `object-tracker.ts`.
- **Overlay marks, choreography & optional wake-word packs**: New hand-drawn SVG mark styles (`packages/web/src/overlay-engine.ts`), draw-while-speaking choreography cues (`packages/web/src/voice-draw-sync.ts`), and additional language phonetic variants for optional `WakeWordListener` standby (`packages/web/src/wake-word.ts`).
- **Localization & accessibility**: Multi-language HUD labels, keyboard shortcuts, and screen-reader announcements in `packages/web/src/index.ts`.
- **DOM targeting & privacy**: Edge-case test coverage in `packages/web/src/__tests__/` for `captureDomSnapshot`, `resolveTargetElement`, and `data-guide-private` redaction.

## Code of Conduct

All contributors are expected to follow our [Code of Conduct](CODE_OF_CONDUCT.md).
