#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

# Read-only diagnostics do not install dependencies or start services.
quickstart_mode=0
prev_arg=''
for arg in "$@"; do
  case "$arg" in
    --help|-h|--check)
      if command -v node >/dev/null 2>&1; then exec node scripts/setup.mjs "$@"; fi
      echo 'Install Node.js from https://nodejs.org/en/download and reopen this installer.' >&2
      exit 1 ;;
    --quickstart|--mode=quickstart)
      quickstart_mode=1 ;;
    quickstart)
      if [ "$prev_arg" = '--mode' ]; then quickstart_mode=1; fi ;;
  esac
  prev_arg="$arg"
done

sdk_built() {
  [ -f packages/core/dist/index.js ] && [ -f packages/web/dist/index.js ] && [ -f packages/server/dist/index.js ]
}

node_version_ok() {
  command -v node >/dev/null 2>&1 && node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||(major===22&&minor>=12)?0:1)'
}

# Offline Web Quickstart needs only Node.js once the SDK is built (no global pnpm, no desktop build).
if [ "$quickstart_mode" = '1' ] && sdk_built && node_version_ok; then
  exec node scripts/setup.mjs "$@"
fi

printf '\nWelcome to LeClicky. This installer will guide you through setup.\n'
guide_install() {
  printf '%s\n%s\n' "$1" "$2" >&2
  [ -t 0 ] && [ -t 1 ] || return 1
  printf 'Open the official download page? [Y/n/q] '
  IFS= read -r answer || return 1
  case "$answer" in
    q|Q) return 1 ;;
    n|N) ;;
    *) if command -v open >/dev/null 2>&1 && [ "$(uname -s)" = Darwin ]; then open "$2" || :
       elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$2" >/dev/null 2>&1 || :; fi ;;
  esac
  printf 'After installing, press Enter to check again (q to quit): '
  IFS= read -r answer || return 1
  case "$answer" in q|Q) return 1 ;; esac
}

while ! node_version_ok || ! command -v npm >/dev/null 2>&1; do
  guide_install 'Node.js 22.12+ and npm are required. Node 24 includes npm.' https://nodejs.org/en/download || exit 1
done

# Keep the pinned package manager inside this checkout, off the user's global PATH.
tool_bin="$PWD/.local/install-tools/node_modules/.bin"
if [ -x "$tool_bin/pnpm" ]; then PATH="$tool_bin:$PATH"; export PATH; fi
if [ "$(pnpm --version 2>/dev/null || :)" != '10.14.0' ]; then
  echo 'Preparing pnpm 10.14.0 for this checkout…'
  npm install --prefix "$PWD/.local/install-tools" --no-save --no-audit --no-fund --ignore-scripts pnpm@10.14.0
  PATH="$tool_bin:$PATH"; export PATH
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  pnpm install --frozen-lockfile
fi

if ! sdk_built; then
  echo "Building LeClicky SDK..."
  pnpm build:sdk
fi

if [ "$quickstart_mode" != '1' ] && [ ! -f apps/desktop/dist/main.js ]; then
  echo "Building LeClicky desktop app..."
  pnpm build:desktop
fi

exec node scripts/setup.mjs "$@"
