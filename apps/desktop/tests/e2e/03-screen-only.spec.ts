// SPEC §L.3 #3 — Screen-only scenario on the test surface (diagram.png, no semantic DOM),
// scenario screen-diagram (« montre-moi où est le gradient »).
import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { inflate, ringFits, launchApp, rectDelta, report, ROOT, SHOTS_DIR, type LaunchedApp, type Rect } from './helpers/app';
import { composite, countColor, decode, EMBER, savePng } from './helpers/composite';

const SIDECAR = JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures/images/diagram.json'), 'utf8'));

let A: LaunchedApp;
test.beforeAll(async () => { A = await launchApp(); });
test.afterAll(async () => { await A?.close(); });

function findPngs(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) out.push(...findPngs(p));
    else if (n.endsWith('.png')) out.push(p);
  }
  return out;
}

test('screen-diagram: Norm1000 → GlobalPt through captureRectGlobalPt, ring within 2 pt, model frame mark-free', async () => {
  const { bounds } = await A.hook<{ bounds: Rect }>('openTestSurface', 'tests/fixtures/images/diagram.png');
  await A.hook('hudAction', { type: 'toggle-logger' }); // keeps the raw model frames on disk
  await A.hook('holdMarks', true);

  // A mark from an earlier turn is on screen over the "minimum" region while the frame is captured.
  const minN = SIDECAR.targets.minimum;
  const toG = (n: { x1: number; y1: number; x2: number; y2: number }): Rect => ({
    x: bounds.x + (n.x1 / 1000) * bounds.width,
    y: bounds.y + (n.y1 / 1000) * bounds.height,
    width: ((n.x2 - n.x1) / 1000) * bounds.width,
    height: ((n.y2 - n.y1) / 1000) * bounds.height,
  });
  // The sidecar boxes are Norm1000 (gradient 229→275 px of 1200: the violet box in diagram.png).
  const preRect = toG(minN);
  const epoch0 = (await A.state()).orchestrator.epoch;
  await A.hook('drawRaw', [{ kind: 'circle', id: 'pre_mark', turnEpoch: epoch0, frameId: 'pre', ink: 'tutor', precision: 'precise', rect: preRect, createdAtMs: Date.now() }]);
  await expect.poll(async () => (await A.state()).marks.find((m: any) => m.id === 'pre_mark')?.state).toBe('drawn');
  const s0 = await A.state();
  const ov0 = Buffer.from(await A.hook<string>('capture', `overlay:${s0.overlays[0].displayId}`), 'base64');
  const preInkOnScreen = countColor(ov0, s0.overlays[0].bounds, inflate(preRect, 20), EMBER, 50);
  expect(preInkOnScreen).toBeGreaterThan(100);

  await A.hook('runScenario', 'screen-diagram');
  await A.hook('waitForIdle', 20_000);
  const s = await A.state();
  expect(s.scenarioError).toBeNull();

  // Frame = the test surface, captured with the overlay hidden.
  const snap = s.lastSnapshot;
  expect(snap.mode).toBe('screen');
  expect(snap.hasImage).toBe(true);
  expect(snap.domNodeCount).toBe(0);
  expect(snap.overlayMarksVisible).toBe(0);
  expect(rectDelta(snap.frame.captureRectGlobalPt, bounds)).toBe(0);
  const ctx = s.trace.filter((t: any) => t.kind === 'context_snapshot');
  expect(ctx.length).toBeGreaterThan(0);
  expect(ctx.every((t: any) => t.payload.overlayMarksVisible === 0)).toBe(true);

  // Mock grounder: the sidecar Norm1000 box, then GlobalPt with captureRectGlobalPt (no scale factor).
  const g = SIDECAR.targets.gradient;
  const expectedNorm = { x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2 };
  const ground = s.trace.find((t: any) => t.kind === 'grounding_result' && t.payload.targets?.length);
  const target = ground.payload.targets[0];
  expect(target.source).toBe('mock');
  const fr = snap.frame.captureRectGlobalPt;
  const expectedG: Rect = {
    x: fr.x + (target.normBox.x1 / 1000) * fr.width,
    y: fr.y + (target.normBox.y1 / 1000) * fr.height,
    width: ((target.normBox.x2 - target.normBox.x1) / 1000) * fr.width,
    height: ((target.normBox.y2 - target.normBox.y1) / 1000) * fr.height,
  };
  const normDiff = Math.max(...(['x1', 'y1', 'x2', 'y2'] as const).map((k) => Math.abs(target.normBox[k] - expectedNorm[k])));
  expect(normDiff).toBe(0);
  expect(rectDelta(target.globalRect, expectedG)).toBeLessThanOrEqual(0.01);

  const circle = s.overlays.flatMap((o: any) => o.commands).find((c: any) => c.kind === 'circle' && c.id !== 'pre_mark');
  expect(circle).toBeTruthy();
  expect(circle.precision).toBe('precise'); // box ≈ 6 % of the frame ≤ 25 %
  expect(rectDelta(circle.rect, expectedG)).toBeLessThanOrEqual(2);
  const call = s.orchestrator.toolCalls[0];
  expect(call.output).toMatchObject({ ok: true, precision: 'precise' });
  // The earlier turn's mark was cleared by the new turn's first mark (D9).
  expect(s.marks.find((m: any) => m.id === 'pre_mark')).toBeUndefined();

  const geo = Object.values(await A.hook<Record<string, any[]>>('getOverlayGeometry')).flat();
  const ring = geo.find((x) => x.id === circle.id);
  expect(ring.state).toBe('drawn');
  const fit = ringFits(ring.shapeBBox, expectedG);
  expect(fit, JSON.stringify(fit)).toMatchObject({ ok: true });

  // The raw model frame (logger snapshot) has no ink where the earlier mark was on screen.
  const pngs = findPngs(path.join(A.home, 'trajectories'));
  expect(pngs.length).toBeGreaterThan(0);
  const framePng = readFileSync(pngs.find((p) => p.includes(snap.imageSha256)) ?? pngs[0]!);
  const fimg = decode(framePng);
  expect(fimg.width).toBe(snap.frame.imageSizePx.width);
  const inkInFrame = countColor(framePng, fr, inflate(preRect, 20), EMBER, 50);
  expect(inkInFrame).toBe(0);

  // Visual proof: test surface + overlay + HUD at their GlobalPt rects.
  const surfacePng = Buffer.from(await A.hook<string>('capture', 'test-surface'), 'base64');
  const ovPng = Buffer.from(await A.hook<string>('capture', `overlay:${s.overlays[0].displayId}`), 'base64');
  const hudPng = Buffer.from(await A.hook<string>('capture', 'hud'), 'base64');
  const crop = inflate(bounds, 16);
  savePng(composite(crop, [
    { png: surfacePng, rect: bounds },
    { png: ovPng, rect: s.overlays[0].bounds },
    { png: hudPng, rect: s.hud.bounds },
  ], { scale: 1 }), path.join(SHOTS_DIR, '03-screen-only-gradient.png'));
  savePng(composite(bounds, [{ png: framePng, rect: fr }], { scale: 1 }), path.join(SHOTS_DIR, '03-model-frame.png'));

  report('03', {
    surfaceBounds: bounds,
    frame: snap.frame,
    sidecarNorm: g,
    normBox: target.normBox,
    expectedGlobal: expectedG,
    groundedGlobal: target.globalRect,
    circleRect: circle.rect,
    circleDeltaPt: rectDelta(circle.rect, expectedG),
    precision: circle.precision,
    ringShapeBBox: ring.shapeBBox,
    ringFit: fit,
    preMarkInkOnScreen: preInkOnScreen,
    preMarkInkInModelFrame: inkInFrame,
    modelFrameSize: { width: fimg.width, height: fimg.height },
    contextSnapshots: ctx.map((t: any) => t.payload.overlayMarksVisible),
  });
});
