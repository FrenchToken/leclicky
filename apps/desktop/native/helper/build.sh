#!/usr/bin/env bash
# Builds the optional native helper (D2) into native/helper/bin/openclicky-helper.
# Needs Xcode command line tools (swiftc). macOS 14+ (ScreenCaptureKit SCScreenshotManager).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos14.0" \
  -framework AppKit -framework ApplicationServices -framework ScreenCaptureKit -framework CoreGraphics -framework ImageIO \
  -o bin/openclicky-helper Sources/main.swift
echo "built $(pwd)/bin/openclicky-helper"
