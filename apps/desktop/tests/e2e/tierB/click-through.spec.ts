// SPEC §L.4 — Tier B: real desktop. Each test preflights the OS permission it needs
// (CGPreflightScreenCaptureAccess, AXIsProcessTrusted, measured by tests/e2e/tierB/click.swift)
// and is skipped with "BLOCKED: <permission>" when it is missing.
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { center, inflate, launchApp, rectDelta, report, ROOT, SHOTS_DIR, sleep, type LaunchedApp, type Rect } from '../helpers/app';
import { formulaTransform, killGuidedChrome, TestChrome } from '../helpers/chrome';
import { colorBBox, composite, countColor, EMBER, savePng } from '../helpers/composite';
import { macProbe, swiftTool } from '../helpers/macos';

const LESSON = pathToFileURL(path.join(ROOT, 'tests/fixtures/pages/lesson.html')).href;
const CLICK = () => swiftTool(path.join(__dirname, 'click.swift'), 'click', ['ApplicationServices', 'CoreGraphics']);

let perms: { screen: boolean; accessibility: boolean };
let A: LaunchedApp;
let C: TestChrome;
let calcG: Rect;
let ring: { shapeBBox: Rect; bbox: Rect };
let toCss: (p: { x: number; y: number }) => { x: number; y: number };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'openclicky-tierb-'));

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  test.setTimeout(90_000);
  perms = JSON.parse(execFileSync(CLICK(), ['preflight'], { encoding: 'utf8' }).trim());
  report('tierB', { preflight: perms, tool: 'tests/e2e/tierB/click.swift (CGPreflightScreenCaptureAccess, AXIsProcessTrusted)', frontmost: macProbe('frontmost') });
  if (!perms.screen && !perms.accessibility) return; // every test is BLOCKED: no app needed
  A = await launchApp();
  await A.hook('openGuidedChrome', LESSON);
  C = await TestChrome.attach(A.home, 'lesson.html');
  await expect.poll(async () => (await A.state()).hud.model.contextMode, { timeout: 6000 }).toBe('dom').catch(async () => {
    await A.hook('hudAction', { type: 'set-context-mode', mode: 'dom' });
  });
  await A.hook('holdMarks', true);
  await A.hook('runScenario', 'dom-lesson');
  await A.hook('waitForIdle', 20_000);
  const s = await A.state();
  const display = s.displays.find((d: any) => d.primary) ?? s.displays[0];
  const T = formulaTransform(await C.metrics(), await C.windowBounds(), display.scaleFactor);
  toCss = T.toCss;
  calcG = T.toGlobal(await C.rectOf('#calc'));
  const geo = Object.values(await A.hook<Record<string, any[]>>('getOverlayGeometry')).flat();
  ring = geo.find((g) => g.kind === 'circle');
  expect(ring).toBeTruthy();
});

test.afterAll(async () => {
  C?.close();
  const home = A?.home;
  await A?.close();
  if (home) { await sleep(500); killGuidedChrome(home); }
  rmSync(tmp, { recursive: true, force: true });
});

function screencapture(r: Rect, name: string): Buffer {
  const file = path.join(tmp, name);
  execFileSync('screencapture', ['-x', '-R', `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`, file]);
  return readFileSync(file);
}

test('real screencapture: the visible ring is over the guided Chrome button (pixel position)', async () => {
  test.skip(!perms.screen, 'BLOCKED: Screen Recording (CGPreflightScreenCaptureAccess() is false)');
  await sleep(300); // window server composites the latest overlay frame
  const region = { x: Math.round(ring.bbox.x - 40), y: Math.round(ring.bbox.y - 40), width: Math.round(ring.bbox.width + 80), height: Math.round(ring.bbox.height + 80) };
  const png = screencapture(region, 'ring.png');
  const inkAround = countColor(png, region, inflate(calcG, 24), EMBER, 70);
  const inkOnButton = countColor(png, region, inflate(calcG, -3), EMBER, 70);
  const inkBox = colorBBox(png, region, EMBER, 70);
  expect(inkAround).toBeGreaterThan(200);
  expect(inkOnButton).toBe(0);
  expect(inkBox).not.toBeNull();
  // Ember pixels on the real screen sit where the renderer says the ring stroke is (casing/shadow excluded).
  const dPos = rectDelta(inkBox!, ring.shapeBBox);
  expect(dPos).toBeLessThanOrEqual(4);
  savePng(composite(region, [{ png, rect: region }]), path.join(SHOTS_DIR, '05-real-desktop-dom-ring.png'));

  const s = await A.state();
  const hb = s.hud.bounds;
  const hudRegion = { x: hb.x - 24, y: hb.y - 24, width: hb.width + 48, height: hb.height + 48 };
  const hudPng = screencapture(hudRegion, 'hud.png');
  savePng(composite(hudRegion, [{ png: hudPng, rect: hudRegion }]), path.join(SHOTS_DIR, '05-real-desktop-hud.png'));
  report('tierB', { region, inkAround, inkOnButton, realInkBBox: inkBox, renderedRingShape: ring.shapeBBox, positionDeltaPt: dPos });
});

test('real CGEvent click through the ring lands on the Chrome button', async () => {
  test.skip(!perms.accessibility, 'BLOCKED: Accessibility (AXIsProcessTrusted() is false for the test process)');
  test.skip(!perms.screen, 'BLOCKED: Screen Recording (CGPreflightScreenCaptureAccess() is false)');
  const before = Number(await C.eval<string>('document.getElementById("count").textContent'));
  const c = center(ring.shapeBBox);
  const out = JSON.parse(execFileSync(CLICK(), ['at', String(c.x), String(c.y)], { encoding: 'utf8' }).trim());
  expect(out.posted).toBe(true);
  await expect.poll(async () => Number(await C.eval<string>('document.getElementById("count").textContent'))).toBe(before + 1);
  report('tierB', { clickGlobal: c, clickCss: toCss(c), counter: [before, before + 1] });
});

test('real CGEvent click on a HUD button does not take focus', async () => {
  test.skip(!perms.accessibility, 'BLOCKED: Accessibility (AXIsProcessTrusted() is false for the test process)');
  const s = await A.state();
  const front = macProbe<{ pid: number }>('frontmost');
  const hb = s.hud.bounds;
  // Hover expands the pill; then click Clear in the expanded layout (second row, second button).
  execFileSync(CLICK(), ['at', String(hb.x + hb.width / 2), String(hb.y + hb.height / 2)]);
  await expect.poll(async () => (await A.state()).hud.expanded, { timeout: 3000 }).toBe(true);
  const e = (await A.state()).hud.bounds;
  const btn = await (await A.page('hud')).locator('#btn-clear').boundingBox();
  execFileSync(CLICK(), ['at', String(e.x + btn!.x + btn!.width / 2), String(e.y + btn!.y + btn!.height / 2)]);
  await sleep(300);
  const after = await A.state();
  expect(after.windows.every((w: any) => !w.focused)).toBe(true);
  expect(macProbe<{ pid: number }>('frontmost').pid).toBe(front.pid);
});
