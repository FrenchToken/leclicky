#!/bin/sh
set -eu
# Finder starts Terminal with a shorter PATH than an interactive login shell.
PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin"
export PATH
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec ./install.sh "$@"
