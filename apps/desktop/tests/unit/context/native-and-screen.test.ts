import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import type { NativeHostBridge } from '../../../src/shared/contracts';
import { createNativeHostBridge, unavailableBridge } from '../../../src/context/native-bridge';
import { ScreenContextProvider } from '../../../src/context/screen-provider';
import { ScreenUnavailableError } from '../../../src/context/errors';
import { createContextRouter } from '../../../src/context/router';

const DISPLAYS = [{ id: '1', bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 25, width: 3440, height: 1415 }, scaleFactor: 1, primary: true }];
const overlay = { setOpacityAndWait: async () => undefined, liveMarkBoxes: () => [] };

describe('NativeHostBridge — unavailable paths', () => {
  it('returns an always-unavailable bridge when the helper binary is missing', async () => {
    const b = createNativeHostBridge({ helperPath: '/nonexistent/openclicky-helper' });
    expect(b.available()).toBe(false);
    for (const r of [
      await b.permissions(),
      await b.frontmostApp(),
      await b.axSummary(),
      await b.axWebAreaFrame(1),
      await b.captureDisplay('1', true),
    ]) {
      expect(r.status).toBe('unavailable');
      expect(r.status === 'unavailable' && r.reason).toMatch(/not found/);
    }
  });

  it('reports unavailable (not a throw) when the helper dies or answers garbage', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'oc-helper-'));
    const fake = path.join(dir, 'fake-helper');
    // Reads one line, prints a non-JSON line and a refusal, then exits.
    writeFileSync(fake, '#!/bin/sh\nread line\necho "not json"\necho \'{"id":1,"ok":false,"reason":"accessibility permission not granted"}\'\nexit 0\n');
    chmodSync(fake, 0o755);
    const b = createNativeHostBridge({ helperPath: fake });
    expect(b.available()).toBe(true);
    const r1 = await b.axWebAreaFrame(123);
    expect(r1).toEqual({ status: 'unavailable', reason: 'accessibility permission not granted' });
    await new Promise((r) => setTimeout(r, 100));
    const r2 = await b.frontmostApp();
    expect(r2.status).toBe('unavailable');
    expect(b.available()).toBe(false);
    b.dispose();
  });

  const realHelper = path.resolve('native/helper/bin/openclicky-helper');
  it.skipIf(!existsSync(realHelper))('real Swift helper: AX calls are unavailable without Accessibility permission', async () => {
    const b = createNativeHostBridge({ helperPath: realHelper });
    const perms = await b.permissions();
    expect(perms.status).toBe('ok');
    if (perms.status === 'ok' && perms.value.accessibility !== 'granted') {
      const ax = await b.axWebAreaFrame(process.pid);
      expect(ax).toEqual({ status: 'unavailable', reason: 'accessibility permission not granted' });
    }
    const front = await b.frontmostApp();
    expect(front.status).toBe('ok');
    b.dispose();
  });
});

describe('ScreenContextProvider — source choice', () => {
  const png = PNG.sync.write(new PNG({ width: 20, height: 10 }));

  it('throws a permission error instead of capturing a wallpaper frame', async () => {
    const electron = {
      systemPreferences: { getMediaAccessStatus: () => 'denied' },
      desktopCapturer: { getSources: async () => { throw new Error('must not be called'); } },
    } as any;
    const p = new ScreenContextProvider({ testMode: false, electron, native: unavailableBridge('missing'), displays: () => DISPLAYS, overlay: () => overlay });
    const err = await p.capture().catch((e) => e);
    expect(err).toBeInstanceOf(ScreenUnavailableError);
    expect(err.code).toBe('screen_permission');
    expect(await p.isAvailable()).toBe(false);
  });

  it('uses the test surface in test mode with overlayMarksVisible 0', async () => {
    const p = new ScreenContextProvider({ testMode: true, displays: () => DISPLAYS, overlay: () => overlay });
    p.setTestSurface({ capture: async () => ({ png, boundsGlobalPt: { x: 10, y: 20, width: 20, height: 10 } }) });
    const s = await p.capture();
    expect(s).toMatchObject({ mode: 'screen', overlayMarksVisible: 0, frame: { captureRectGlobalPt: { x: 10, y: 20, width: 20, height: 10 }, imageSizePx: { width: 20, height: 10 } } });
    expect(s.imageSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.lastSourceId).toBe('test-surface');
  });

  it('prefers the native helper when it reports screen permission, and adds app context', async () => {
    const frame = { frameId: 'fx', displayId: '1', captureRectGlobalPt: DISPLAYS[0]!.bounds, imageSizePx: { width: 20, height: 10 }, scaleFactor: 1 };
    const native: NativeHostBridge = {
      available: () => true,
      permissions: async () => ({ status: 'ok', value: { screen: 'granted', accessibility: 'denied' } }),
      captureDisplay: async () => ({ status: 'ok', value: { png, frame } }),
      frontmostApp: async () => ({ status: 'ok', value: { name: 'Preview', bundleId: 'com.apple.Preview', pid: 5 } }),
      axSummary: async () => ({ status: 'unavailable', reason: 'accessibility permission not granted' }),
      axWebAreaFrame: async () => ({ status: 'unavailable', reason: 'n/a' }),
    };
    const p = new ScreenContextProvider({ testMode: false, native, displays: () => DISPLAYS, overlay: () => overlay });
    const s = await p.capture();
    expect(p.lastSourceId).toBe('native-helper');
    expect(s.frame.frameId).toBe('fx');
    expect(s.app).toEqual({ name: 'Preview', bundleId: 'com.apple.Preview' });
    expect(s.axSummary).toBeUndefined();
  });
});

describe('ContextRouter without guided Chrome', () => {
  it('is in screen mode, has no DOM grounder, and honours forceMode', async () => {
    const router = createContextRouter({
      home: mkdtempSync(path.join(os.tmpdir(), 'oc-home-')), testMode: true, electron: null, displays: () => DISPLAYS, getOverlayController: () => overlay,
    });
    expect(await router.mode()).toBe('screen');
    expect(router.domGrounder()).toBeNull();
    router.forceMode('dom');
    expect(await router.mode()).toBe('dom');
    await expect(router.capture()).rejects.toMatchObject({ code: 'dom_unavailable' });
    router.forceMode('auto');
    const target = { label: 'x', normBox: { x1: 0, y1: 0, x2: 10, y2: 10 }, globalRect: { x: 0, y: 0, width: 1, height: 1 }, source: 'vision' as const };
    const snap = { snapshotId: 's', frameId: 'f', capturedAtMs: 0, mode: 'screen' as const, overlayMarksVisible: 0 as const, frame: { frameId: 'f', displayId: '1', captureRectGlobalPt: DISPLAYS[0]!.bounds, imageSizePx: { width: 1, height: 1 }, scaleFactor: 1 } };
    expect(await router.recheck(target, snap)).toEqual({ status: 'same', target });
    await router.dispose();
  });
});
