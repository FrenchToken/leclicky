// SPEC §L.3 #1 — Launch: one click-through overlay per display, HUD idle on mock-e2e, no focus taken.
import { expect, test } from '@playwright/test';
import path from 'node:path';
import { launchApp, rectDelta, report, sleep, SHOTS_DIR, type LaunchedApp } from './helpers/app';
import { composite, opaqueFraction, savePng } from './helpers/composite';
import { macProbe, windowsOf } from './helpers/macos';

let A: LaunchedApp;
let frontBefore: { name: string; bundleId: string; pid: number };

test.beforeAll(async () => {
  frontBefore = macProbe('frontmost');
  A = await launchApp();
});
test.afterAll(async () => { await A?.close(); });

test('overlays: one per display, display bounds, transparent, click-through, unfocusable, screen-saver level', async () => {
  const s = await A.state();
  expect(s.displays.length).toBeGreaterThan(0);
  expect(s.overlays).toHaveLength(s.displays.length);
  const levels = macProbe<{ screenSaver: number }>('levels');
  const cg = windowsOf(A.pid);
  for (const d of s.displays) {
    const o = s.overlays.find((x: any) => x.displayId === d.id);
    expect(o, `overlay for display ${d.id}`).toBeTruthy();
    expect(rectDelta(o.bounds, d.bounds)).toBe(0);
    expect(o.ignoreMouseEvents).toBe(true);
    expect(o.focusable).toBe(false);
    expect(o.alwaysOnTop).toBe(true);
    expect(o.alwaysOnTopLevel).toBe('screen-saver');
    expect(o.visible).toBe(true);
    expect(o.focused).toBe(false);
    // Window server view of the same window: bounds and layer (kCGWindowLayer needs no permission).
    const w = cg.find((x) => x.onscreen && rectDelta(x.bounds, d.bounds) === 0);
    expect(w, `CG window with display bounds ${JSON.stringify(d.bounds)}`).toBeTruthy();
    expect(w!.layer).toBe(levels.screenSaver);
    // Transparent: with no mark, a capturePage of the overlay is fully clear.
    const png = Buffer.from(await A.hook<string>('capture', `overlay:${d.id}`), 'base64');
    const opaque = opaqueFraction(png);
    expect(opaque).toBeLessThan(0.001);
    report('01', { display: d.id, bounds: d.bounds, scaleFactor: d.scaleFactor, cgLayer: w!.layer, screenSaverLevel: levels.screenSaver, overlayOpaqueFraction: opaque });
  }
});

test('HUD: visible, non-activating panel, idle, profile mock-e2e', async () => {
  const s = await A.state();
  expect(s.hud).not.toBeNull();
  expect(s.hud.visible).toBe(true);
  expect(s.hud.focusable).toBe(false);
  expect(s.hud.type).toBe('panel');
  expect(s.hud.model.phase).toBe('idle');
  expect(s.hud.model.profile).toBe('mock-e2e');
  expect(s.profile).toBe('mock-e2e');
  expect(s.hud.model.egress).toBe('mock');
  const hudPage = await A.page('hud');
  await expect(hudPage.locator('body')).toHaveAttribute('data-phase', 'idle');
  await expect(hudPage.locator('#status')).toHaveText('Ready');
  // HUD sits inside the primary work area, bottom-right, 16 pt inset.
  const primary = s.displays.find((d: any) => d.primary);
  const wa = primary.workArea;
  expect(s.hud.bounds.x + s.hud.bounds.width).toBe(wa.x + wa.width - 16);
  expect(s.hud.bounds.y + s.hud.bounds.height).toBe(wa.y + wa.height - 16);
  const cgHud = windowsOf(A.pid).find((x) => x.onscreen && rectDelta(x.bounds, s.hud.bounds) === 0);
  expect(cgHud, 'HUD in the window server').toBeTruthy();
  expect(cgHud!.layer).toBeGreaterThanOrEqual(macProbe<{ screenSaver: number }>('levels').screenSaver);
  report('01', { hudBounds: s.hud.bounds, hudCgLayer: cgHud!.layer, permissions: s.hud.model.permissions });
});

test('no OpenClicky window takes focus: after launch and after a HUD button click', async () => {
  const ours = new Set<number>((await A.state()).windows.map((w: any) => w.id));
  const afterLaunch = await A.state();
  const frontAfterLaunch = macProbe<{ name: string; pid: number; bundleId: string }>('frontmost');
  expect(afterLaunch.focusedWindowId === null || !ours.has(afterLaunch.focusedWindowId)).toBe(true);
  expect(afterLaunch.windows.every((w: any) => !w.focused)).toBe(true);
  expect(frontAfterLaunch.pid).not.toBe(A.pid);

  // Hover expands the pill (300 ms), then click "Clear" — dispatched by Playwright into the HUD renderer.
  const hud = await A.page('hud');
  await hud.hover('#hud');
  await expect.poll(async () => (await A.state()).hud.expanded, { timeout: 3000 }).toBe(true);
  await expect(hud.locator('#btn-clear')).toBeVisible();
  await hud.click('#btn-clear');
  await sleep(300);
  const afterClick = await A.state();
  const frontAfterClick = macProbe<{ name: string; pid: number; bundleId: string }>('frontmost');
  expect(afterClick.focusedWindowId === null || !ours.has(afterClick.focusedWindowId)).toBe(true);
  expect(afterClick.windows.every((w: any) => !w.focused)).toBe(true);
  expect(frontAfterClick.pid).not.toBe(A.pid);
  const isActive = await A.app.evaluate(({ app }) => (app as any).isActive?.() ?? null).catch(() => null);

  // HUD capture for the visual proof while expanded.
  const hudPng = Buffer.from(await A.hook<string>('capture', 'hud'), 'base64');
  const b = afterClick.hud.bounds;
  const crop = { x: b.x - 24, y: b.y - 24, width: b.width + 48, height: b.height + 48 };
  savePng(composite(crop, [{ png: hudPng, rect: b }], { background: [52, 58, 70] }), path.join(SHOTS_DIR, '01-launch-hud.png'));

  const nsWarnings = A.logs.filter((l) => /nonactivating/i.test(l));
  report('01', {
    frontmostBefore: frontBefore,
    frontmostAfterLaunch: frontAfterLaunch,
    frontmostAfterHudClick: frontAfterClick,
    focusedWindowIdAfterLaunch: afterLaunch.focusedWindowId,
    focusedWindowIdAfterClick: afterClick.focusedWindowId,
    electronAppIsActive: isActive,
    hudExpanded: afterClick.hud.expanded,
    nonactivatingPanelWarnings: nsWarnings,
    clickPath: 'Playwright page.click (CDP Input into the HUD renderer); a real window-server click is tier B',
  });
});
