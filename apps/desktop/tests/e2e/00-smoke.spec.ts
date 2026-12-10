import { _electron as electron, expect, test } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface SmokeState {
  displays: Array<{ id: string; bounds: { x: number; y: number; width: number; height: number } }>;
  overlays: Array<{ displayId: string; ignoreMouseEvents: boolean; focusable: boolean; alwaysOnTopLevel: string }>;
  hud: { model: { phase: string; profile: string }; focusable: boolean } | null;
  profile: string | null;
}

test('app launches with one overlay per display and a HUD', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'openclicky-e2e-'));
  // Terminals inside Electron-based editors export ELECTRON_RUN_AS_NODE, which makes Electron run as Node.
  const { ELECTRON_RUN_AS_NODE: _drop, ...baseEnv } = process.env;
  const app = await electron.launch({
    args: ['dist/main.js'],
    env: { ...baseEnv, OPENCLICKY_TEST: '1', OPENCLICKY_PROFILE: 'mock-e2e', OPENCLICKY_HOME: home } as Record<string, string>,
  });
  try {
    await app.firstWindow();
    await expect
      .poll(async () => app.evaluate(() => (globalThis as any).__openclicky?.getState?.()?.hud?.model?.profile ?? null))
      .toBe('mock-e2e');
    const state = (await app.evaluate(() => (globalThis as any).__openclicky.getState())) as SmokeState;
    expect(state.displays.length).toBeGreaterThan(0);
    expect(state.overlays).toHaveLength(state.displays.length);
    expect(new Set(state.overlays.map((o) => o.displayId))).toEqual(new Set(state.displays.map((d) => d.id)));
    for (const o of state.overlays) {
      expect(o.ignoreMouseEvents).toBe(true);
      expect(o.focusable).toBe(false);
      expect(o.alwaysOnTopLevel).toBe('screen-saver');
    }
    expect(state.hud).not.toBeNull();
    expect(state.hud!.focusable).toBe(false);
    expect(state.hud!.model.phase).toBe('idle');
    expect(state.profile).toBe('mock-e2e');
  } finally {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  }
});
