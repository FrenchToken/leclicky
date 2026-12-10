// Compiles and runs the small Swift tools used by the specs (cached under test-results/bin).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './app';

const BIN_DIR = path.join(ROOT, 'test-results', 'bin');

export function swiftTool(source: string, name: string, frameworks: string[]): string {
  const out = path.join(BIN_DIR, name);
  if (existsSync(out) && statSync(out).mtimeMs >= statSync(source).mtimeMs) return out;
  mkdirSync(BIN_DIR, { recursive: true });
  execFileSync('swiftc', ['-O', '-o', out, ...frameworks.flatMap((f) => ['-framework', f]), source], { stdio: 'pipe', timeout: 180_000 });
  return out;
}

let probe: string | null = null;
export function macProbe<T = any>(...args: string[]): T {
  probe ??= swiftTool(path.join(__dirname, 'mac-probe.swift'), 'mac-probe', ['AppKit', 'ApplicationServices', 'CoreGraphics']);
  return JSON.parse(execFileSync(probe, args, { encoding: 'utf8', timeout: 10_000 }).trim()) as T;
}

/** Electron windows live in the browser (main) process: its pid owns every NSWindow. */
export function windowsOf(pid: number): Array<{ id: number; layer: number; alpha: number; onscreen: boolean; bounds: { x: number; y: number; width: number; height: number } }> {
  return macProbe('windows', String(pid));
}
