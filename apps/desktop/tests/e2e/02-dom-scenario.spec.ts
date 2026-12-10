// SPEC §L.3 #2 — DOM scenario in guided Chrome on lesson.html, scenario dom-lesson
// (« entoure le bouton Calculer et explique la formule softmax »).
import { expect, test } from '@playwright/test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { center, inflate, ringFits, launchApp, rectDelta, report, ROOT, SHOTS_DIR, sleep, union, type LaunchedApp, type Rect } from './helpers/app';
import { killGuidedChrome, TestChrome, formulaTransform } from './helpers/chrome';
import { colorBBox, composite, countColor, EMBER, savePng } from './helpers/composite';

const LESSON = pathToFileURL(path.join(ROOT, 'tests/fixtures/pages/lesson.html')).href;

let A: LaunchedApp;
let C: TestChrome | null = null;

test.beforeAll(async () => {
  A = await launchApp();
});
test.afterAll(async () => {
  C?.close();
  const home = A?.home;
  await A?.close();
  if (home) {
    await sleep(500);
    const killed = killGuidedChrome(home);
    report('02', { chromeLeftAfterAppClose: killed });
  }
});

test('dom-lesson: circle on Calculer + highlight on softmax, D3 mapping within 2 pt, click routing', async () => {
  test.setTimeout(90_000);
  const opened = await A.hook('openGuidedChrome', LESSON);
  expect(opened.open).toBe(true);
  C = await TestChrome.attach(A.home, 'lesson.html');
  await C.eval('document.readyState').then((s) => expect(s).toBe('complete'));

  // Mode: DOM when the guided page has focus (document.hasFocus via CDP), polled by the app every 2 s.
  let forced = false;
  try {
    await expect.poll(async () => (await A.state()).hud.model.contextMode, { timeout: 5000 }).toBe('dom');
  } catch {
    forced = true;
    await A.hook('hudAction', { type: 'set-context-mode', mode: 'dom' });
  }

  await A.hook('holdMarks', true);
  await A.hook('runScenario', 'dom-lesson');
  await A.hook('waitForIdle', 20_000);
  const s = await A.state();
  expect(s.scenarioError).toBeNull();

  // Snapshot: DOM nodes + PNG, formula origin, not verified.
  const snap = s.lastSnapshot;
  expect(snap.mode).toBe('dom');
  expect(snap.domNodeCount).toBeGreaterThan(0);
  expect(snap.hasImage).toBe(true);
  expect(snap.overlayMarksVisible).toBe(0);
  expect(snap.originSource).toBe('formula');
  expect(snap.originVerified).toBe(false);
  const calls = s.orchestrator.toolCalls;
  expect(calls.map((c: any) => c.name)).toEqual(['circle', 'highlight']);
  for (const c of calls) {
    expect(c.output.ok).toBe(true);
    expect(c.output.precision).toBe('precise');
    expect(c.output.note).toBe('origin unverified');
    expect(c.mode).toBe('dom');
  }
  const groundings = s.trace.filter((t: any) => t.kind === 'grounding_result' && t.payload.targets?.length);
  expect(groundings.map((g: any) => g.payload.targets[0].source)).toEqual(['dom', 'dom']);

  // Independent D3 mapping from the test's own CDP session.
  const display = s.displays.find((d: any) => d.primary) ?? s.displays[0];
  const metrics = await C.metrics();
  const win = await C.windowBounds();
  const T = formulaTransform(metrics, win, display.scaleFactor);
  const calcCss = await C.rectOf('#calc');
  // A text node is grounded to its text (Range over its contents), not its padded box.
  const softBoxCss = await C.rectOf('#softmax');
  const softCss = await C.textRectOf('#softmax');
  const calcG = T.toGlobal(calcCss);
  const softG = T.toGlobal(softCss);
  const softBoxG = T.toGlobal(softBoxCss);

  const live = s.overlays.flatMap((o: any) => o.commands);
  const circle = live.find((c: any) => c.kind === 'circle');
  const hl = live.find((c: any) => c.kind === 'highlight');
  expect(circle, 'circle command live').toBeTruthy();
  expect(hl, 'highlight command live').toBeTruthy();
  expect(circle.precision).toBe('precise');
  expect(hl.precision).toBe('precise');
  const circleDelta = rectDelta(circle.rect, calcG);
  const hlUnion = union(hl.rects);
  const hlDelta = rectDelta(hlUnion, softG);
  expect(circleDelta).toBeLessThanOrEqual(2);
  expect(hlDelta).toBeLessThanOrEqual(2);
  // The app's own frame = the viewport in GlobalPt, same as ours.
  expect(rectDelta(snap.frame.captureRectGlobalPt, T.viewportGlobal())).toBeLessThanOrEqual(2);

  // Rendered SVG geometry (live, from the overlay renderer).
  const geo = Object.values(await A.hook<Record<string, any[]>>('getOverlayGeometry')).flat();
  const ring = geo.find((g) => g.kind === 'circle');
  const band = geo.find((g) => g.kind === 'highlight');
  expect(ring.state).toBe('drawn');
  expect(band.state).toBe('drawn');
  const ringC = center(ring.shapeBBox);
  // Ring = ellipse around the rect + 8 pt padding, tilted −8° ± 4°: it encloses the button.
  const fit = ringFits(ring.shapeBBox, calcG);
  expect(fit, JSON.stringify(fit)).toMatchObject({ ok: true });
  expect(rectDelta(band.shapeBBox, inflate(softG, 2))).toBeLessThanOrEqual(3);

  // Pixels: the overlay capture has Ember ink around the button, none on the button itself.
  const ovId = s.overlays[0].displayId;
  const ovRect = s.overlays[0].bounds;
  const ovPng = Buffer.from(await A.hook<string>('capture', `overlay:${ovId}`), 'base64');
  const inkBox = colorBBox(ovPng, ovRect, EMBER, 50);
  expect(inkBox).not.toBeNull();
  const inkOnButton = countColor(ovPng, ovRect, inflate(calcG, -3), EMBER, 50);
  const inkAround = countColor(ovPng, ovRect, inflate(calcG, 24), EMBER, 50);
  expect(inkAround).toBeGreaterThan(200);
  expect(inkOnButton).toBe(0);

  // Visual proof: Chrome viewport screenshot + transparent overlay + HUD at their GlobalPt rects.
  const pagePng = await C.screenshot();
  const hudPng = Buffer.from(await A.hook<string>('capture', 'hud'), 'base64');
  const crop = inflate(union([calcG, softG, ring.bbox, band.bbox]), 48);
  savePng(
    composite(crop, [
      { png: pagePng, rect: T.viewportGlobal() },
      { png: ovPng, rect: ovRect },
      { png: hudPng, rect: s.hud.bounds },
    ]),
    path.join(SHOTS_DIR, '02-dom-circle-highlight.png'),
  );

  // Coordinate routing (D16): click at the inverse-mapped centre of the rendered ring.
  const before = Number(await C.eval<string>('document.getElementById("count").textContent'));
  const css = T.toCss(ringC);
  await C.click(css);
  await expect.poll(async () => Number(await C!.eval<string>('document.getElementById("count").textContent'))).toBe(before + 1);
  const hit = await C.eval<string>(`document.elementFromPoint(${css.x}, ${css.y})?.id ?? ''`);
  expect(hit).toBe('calc');

  report('02', {
    contextModeForced: forced,
    display: { scaleFactor: display.scaleFactor, bounds: display.bounds },
    chromeWindow: win,
    metrics,
    transform: { zoom: T.zoom, origin: T.origin, chromeTop: T.chromeTop, border: T.border },
    appViewport: snap.viewport,
    originSource: snap.originSource,
    originVerified: snap.originVerified,
    domNodeCount: snap.domNodeCount,
    calcGlobal: calcG,
    circleRect: circle.rect,
    circleDeltaPt: circleDelta,
    softmaxTextGlobal: softG,
    softmaxBoxGlobal: softBoxG,
    highlightVsPaddedBoxPt: rectDelta(hlUnion, softBoxG),
    highlightUnion: hlUnion,
    highlightLines: hl.rects.length,
    highlightDeltaPt: hlDelta,
    ringShapeBBox: ring.shapeBBox,
    ringFit: fit,
    ringLabel: ring.labelBBox ?? null,
    inkPixelsAroundButton: inkAround,
    inkPixelsOnButton: inkOnButton,
    clickCss: css,
    counter: { before, after: before + 1 },
    hitElement: hit,
    toolOutputs: calls.map((c: any) => c.output),
  });
});
