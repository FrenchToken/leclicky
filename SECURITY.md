# Security Policy

## Supported Versions

Security fixes are applied to the latest release on the default branch.

| Version | Supported |
| --- | --- |
| `0.1.x` (latest) | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, report vulnerabilities privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab).

Include as much of the following as you can:

- Affected package (`@leclicky/core`, `@leclicky/web`, `@leclicky/server`, `@leclicky/desktop`, or setup scripts)
- Steps to reproduce or a minimal proof of concept
- Impact assessment (e.g., secret exposure, DOM redaction bypass, unauthorized handler execution)

We aim to acknowledge reports within **48 hours** and provide a remediation timeline or patch promptly.

## Security & Privacy Architecture

LeClicky is designed around local-first credential handling, transparent voice privacy boundaries, and strict client/server separation:

### 1. Local API Key Storage (`0600`) & Wake-Word Privacy
- API keys entered during `./install.sh` or `pnpm run setup` are masked on input and stored outside Git in `~/.leclicky/.env` with `0600` file permissions (override the directory with `LECLICKY_HOME`).
- Browser bundles (`@leclicky/web`) never receive long-lived API keys. `@leclicky/server` mints short-lived ephemeral OpenAI Realtime session tokens server-side via `createRealtimeSessionHandler`.
- `WakeWordListener` uses the browser's built-in `SpeechRecognition` API (zero OpenAI/LeClicky API cost while waiting; depending on the browser/OS, the browser's own speech engine may process audio on-device or via the browser vendor's speech service). Disclose microphone usage before enabling wake-word mode. Wake-word mode applies to browser/PWA surfaces; the native macOS desktop overlay triggers Talk via the global hotkey `Control+Alt+Space`.

### 2. Automatic DOM Redaction (`data-guide-private`)
- `@leclicky/web`'s DOM snapshot and HTML sanitizer (`captureDomSnapshot`, `extractCleanHtml`) automatically exclude:
  - Any element (or descendant) marked with `data-guide-private` or `data-sensitive`
  - `<input type="password">`, `<input type="hidden">`, and fields with `autocomplete` containing `password`, `cc-`, or `one-time-code`
  - Inputs whose `name` or `id` matches sensitive patterns (`pass`, `pwd`, `secret`, `token`, `otp`, `pin`, `cvv`, `cvc`, `card`, `iban`, `nir`, `ssn`, `secu`)
  - Input values in general unless explicitly opted in with `data-guide-readable`
  - All LeClicky HUD/overlay elements (`[data-openclicky-ui]`)

### 3. Server Endpoint Authorization & Limits
- Every route handler in `@leclicky/server` (`createRealtimeSessionHandler`, `createSpeakHandler`, `createRunModelHandler`, `createModelsStatusHandler`, `createVisualExplainerHandler`) supports an `authorize(req, body)` guard that runs before provider calls.
- Always configure `authorize` (and rate limiting) before exposing `@leclicky/server` routes beyond `127.0.0.1`.
- `createVisualExplainerHandler` enforces JSON content-type checks, an 8 KiB streamed request body cap, concurrency limits, a 32 KiB output artifact cap, and `Cache-Control: no-store`.

### 4. Release Hygiene Checks
- Every pull request runs `node scripts/check-release-files.mjs` (blocking `.env`, key files, SQLite databases, and local runtime state) alongside automated Gitleaks secret scanning.
