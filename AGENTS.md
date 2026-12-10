# Maintenance

Read the nearest package manifest before changing an interface. Build core, web and server with `pnpm build:sdk` before checking consumers. Run `pnpm typecheck` and `pnpm test:sdk`. Use the mock profile in automated tests. Keep recordings, credentials and local profiles outside version control.


## T3 Code

Open this checkout as a project in T3 Code. Use the same package commands as the local CI workflow. Use temporary home and data directories for first-run checks. Keep release commits separate from runtime state. A public release is a separate maintainer action.
