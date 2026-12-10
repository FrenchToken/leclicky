// Shared launcher for the E2E specs: Playwright `_electron` with OPENCLICKY_TEST=1, a fresh
// OPENCLICKY_HOME, stdout/stderr captured (macOS AppKit warnings land on stderr).
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(__dirname, '../../..');
export const SHOTS_DIR = path.join(ROOT, 'docs/e2e-screenshots');

export interface Rect { x: number; y: number; width: number; height: number }

export interface LaunchedApp {
  app: ElectronApplication;
  home: string;
  pid: number;
  logs: string[];
  /** Calls a hook on globalThis.__openclicky in the main process. */
  hook<T = any>(name: string, ...args: unknown[]): Promise<T>;
  state(): Promise<any>;
  /** Playwright page of one app window, by its renderer `kind` query (hud, overlay, test-surface). */
  page(kind: string, displayId?: string): Promise<Page>;
  close(): Promise<void>;
}

export async function launchApp(extraEnv: Record<string, string> = {}): Promise<LaunchedApp> {
  const home = mkdtempSync(path.join(os.tmpdir(), 'openclicky-e2e-'));
  // Terminals inside Electron-based editors export ELECTRON_RUN_AS_NODE, which makes Electron run as Node.
  const { ELECTRON_RUN_AS_NODE: _drop, ...baseEnv } = process.env;
  const app = await electron.launch({
    args: [path.join(ROOT, 'dist/main.js')],
    cwd: ROOT,
    env: { ...baseEnv, OPENCLICKY_TEST: '1', LECLICKY_HOME: home, OPENAI_API_KEY: 'synthetic-e2e-only', OPENCLICKY_PROFILE: 'mock-e2e', OPENCLICKY_HOME: home, ...extraEnv } as Record<string, string>,
  });
  const logs: string[] = [];
  const proc = app.process();
  proc.stdout?.on('data', (d: Buffer) => logs.push(...d.toString('utf8').split('\n').filter(Boolean).map((l) => `[out] ${l}`)));
  proc.stderr?.on('data', (d: Buffer) => logs.push(...d.toString('utf8').split('\n').filter(Boolean).map((l) => `[err] ${l}`)));
  await app.firstWindow();
  const hook = <T>(name: string, ...args: unknown[]): Promise<T> =>
    app.evaluate(async (_e, [n, a]) => {
      const h = (globalThis as any).__openclicky;
      if (!h) throw new Error('test hooks not installed');
      return await h[n as string](...(a as unknown[]));
    }, [name, args] as const) as Promise<T>;
  await expect.poll(() => app.evaluate(() => (globalThis as any).__openclicky?.getState?.()?.hud?.model?.profile ?? null), { timeout: 15_000 }).not.toBeNull();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__openclicky.getState().overlays.every((o: any) => o.ready && o.visible)), { timeout: 15_000 }).toBe(true);
  const launched: LaunchedApp = {
    app,
    home,
    pid: proc.pid!,
    logs,
    hook,
    state: () => hook('getState'),
    async page(kind: string, displayId?: string): Promise<Page> {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        for (const p of app.windows()) {
          const u = new URL(p.url());
          if (u.searchParams.get('kind') === kind && (!displayId || u.searchParams.get('displayId') === displayId)) return p;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`no window of kind ${kind}`);
    },
    async close() {
      try { await hook('holdMarks', false); } catch { /* app may be gone */ }
      // app.close() quits Electron; AppController.shutdown() closes guided Chrome (router.dispose).
      await app.close().catch(() => undefined);
      rmSync(home, { recursive: true, force: true });
    },
  };
  return launched;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function center(r: Rect): { x: number; y: number } {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

export function inflate(r: Rect, d: number): Rect {
  return { x: r.x - d, y: r.y - d, width: r.width + 2 * d, height: r.height + 2 * d };
}

export function union(rs: Rect[]): Rect {
  const x1 = Math.min(...rs.map((r) => r.x)), y1 = Math.min(...rs.map((r) => r.y));
  const x2 = Math.max(...rs.map((r) => r.x + r.width)), y2 = Math.max(...rs.map((r) => r.y + r.height));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** Max absolute difference over x, y, right and bottom edges. */
export function rectDelta(a: Rect, b: Rect): number {
  return Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.x + a.width - (b.x + b.width)),
    Math.abs(a.y + a.height - (b.y + b.height)),
  );
}

/** One line per measurement, printed in the run output and collected into REPORT.md by hand. */
export function report(spec: string, data: Record<string, unknown>): void {
  console.log(`[report ${spec}] ${JSON.stringify(data)}`);
}

/**
 * A drawn ring encloses its target, and its bbox centre is near the target centre. The tolerance
 * scales with the ring (tilt −8° ± 4° and the 1.08-turn overshoot shift the bbox): 3 % of the diagonal, at least 6 pt.
 */
export function ringFits(ring: Rect, target: Rect): { encloses: boolean; centreOffsetPt: number; tolerancePt: number; ok: boolean } {
  const encloses = ring.x < target.x && ring.y < target.y && ring.x + ring.width > target.x + target.width && ring.y + ring.height > target.y + target.height;
  const a = center(ring), b = center(target);
  const centreOffsetPt = Math.hypot(a.x - b.x, a.y - b.y);
  const tolerancePt = Math.max(6, 0.03 * Math.hypot(ring.width, ring.height));
  return { encloses, centreOffsetPt, tolerancePt, ok: encloses && centreOffsetPt <= tolerancePt };
}
