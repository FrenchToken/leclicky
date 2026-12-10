// SPEC §L.3 #4 — Barge-in, provider swap to mock vLLM over HTTP, export bundle.
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { validateBundle } from '../../src/export/exporter';
import { start as startMockVllm, type MockVllmServerHandle } from '../fixtures/mock-vllm-server';
import { inflate, ringFits, launchApp, rectDelta, report, SHOTS_DIR, sleep, type LaunchedApp, type Rect } from './helpers/app';
import { composite, countColor, EMBER, savePng } from './helpers/composite';

let A: LaunchedApp;
let vllm: MockVllmServerHandle;
let surface: Rect;
const GRADIENT_NORM: [number, number, number, number] = [229, 323, 408, 658];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  // Qwen-style bbox_2d (xyxy-norm1000) for "gradient" = the sidecar box of diagram.png, so the ring lands on the real violet box.
  vllm = await startMockVllm({ targets: { gradient: GRADIENT_NORM } });
  A = await launchApp({ OPENCLICKY_VLLM_BASE_URL: vllm.baseUrl });
  surface = (await A.hook<{ bounds: Rect }>('openTestSurface', 'tests/fixtures/images/diagram.png')).bounds;
});
test.afterAll(async () => {
  await A?.close();
  await vllm?.stop();
});

const normToG = (n: { x1: number; y1: number; x2: number; y2: number }, f: Rect): Rect => ({
  x: f.x + (n.x1 / 1000) * f.width,
  y: f.y + (n.y1 / 1000) * f.height,
  width: ((n.x2 - n.x1) / 1000) * f.width,
  height: ((n.y2 - n.y1) / 1000) * f.height,
});

test('barge-in: epoch++, interrupt with played ms, grounding cancelled, no old-epoch draw, marks dimmed to 0.45', async () => {
  test.setTimeout(60_000);
  await A.hook('holdMarks', true);
  const s0 = await A.state();
  const epoch0 = s0.orchestrator.epoch;
  // One visible mark first (around the "minimum" dot).
  const markRect = normToG({ x1: 600, y1: 708, x2: 634, y2: 758 }, surface);
  await A.hook('drawRaw', [{ kind: 'circle', id: 'visible_mark', turnEpoch: epoch0, frameId: 'pre', ink: 'tutor', precision: 'precise', rect: markRect, label: 'minimum', createdAtMs: Date.now() }]);
  await expect.poll(async () => (await A.state()).marks.find((m: any) => m.id === 'visible_mark')?.state).toBe('drawn');

  // Record every opacity the dim layer takes (MutationObserver in the overlay renderer).
  const overlay = await A.page('overlay', s0.overlays[0].displayId);
  await overlay.evaluate(() => {
    const el = document.getElementById('dim-layer')!;
    const log: Array<[number, number]> = [];
    (window as any).__dimLog = log;
    new MutationObserver(() => log.push([performance.now(), Number(el.getAttribute('opacity') ?? '1')])).observe(el, { attributes: true, attributeFilter: ['opacity'] });
  });

  const t0 = Date.now();
  await A.hook('runScenario', 'barge-in');
  // While the user speaks (listening), capture the dimmed mark as soon as the dim layer reaches 0.45.
  let dimmedShot: { ov: Buffer; surf: Buffer; hud: Buffer; opacity: number; phase: string } | null = null;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && !dimmedShot) {
    const op = await overlay.evaluate(() => Number(document.getElementById('dim-layer')!.getAttribute('opacity') ?? '1'));
    const phase = (await A.state()).orchestrator.phase;
    if (phase === 'listening' && op <= 0.4501) {
      const [ov, surf, hud] = await Promise.all([
        A.hook<string>('capture', `overlay:${s0.overlays[0].displayId}`),
        A.hook<string>('capture', 'test-surface'),
        A.hook<string>('capture', 'hud'),
      ]);
      dimmedShot = { ov: Buffer.from(ov, 'base64'), surf: Buffer.from(surf, 'base64'), hud: Buffer.from(hud, 'base64'), opacity: op, phase };
    }
    await sleep(10);
  }
  await A.hook('waitForIdle', 15_000);
  const s = await A.state();
  expect(s.scenarioError).toBeNull();
  const dimLog = await overlay.evaluate(() => (window as any).__dimLog as Array<[number, number]>);
  const minDim = Math.min(1, ...dimLog.map((x) => x[1]));

  // Epoch and interrupt.
  const intr = s.orchestrator.interrupts;
  expect(intr.length).toBeGreaterThanOrEqual(1);
  const barge = intr[0];
  expect(barge.epochAfter).toBe(barge.epochBefore + 1);
  expect(s.orchestrator.epoch).toBeGreaterThan(epoch0);
  expect(barge.playedMs).toBeGreaterThanOrEqual(500);
  expect(barge.playedMs).toBeLessThanOrEqual(900);
  const mock = await A.hook<{ interrupts: Array<{ playedMs: number; itemId?: string }> }>('mockProvider');
  expect(mock.interrupts.length).toBeGreaterThanOrEqual(1);
  expect(mock.interrupts[0]!.playedMs).toBe(barge.playedMs);

  // Grounding cancelled.
  expect(s.orchestrator.cancelledJobs.map((j: any) => j.note)).toContain('delegation cancelled');
  const cancelledTrace = s.trace.filter((t: any) => t.kind === 'grounding_result' && t.payload.status === 'cancelled');
  expect(cancelledTrace.length).toBe(1);
  const circleCall = s.orchestrator.toolCalls.find((c: any) => c.name === 'circle');
  expect(circleCall.output).toMatchObject({ ok: false, reason: 'cancelled' });

  // No command of the old epoch drawn after the barge-in; the gradient ring was never drawn.
  const late = s.orchestrator.drawLog.filter((d: any) => d.atMs >= barge.atMs && d.epoch < barge.epochAfter);
  expect(late).toEqual([]);
  expect(s.orchestrator.drawLog.filter((d: any) => d.id !== 'visible_mark')).toEqual([]);
  expect(s.marks.map((m: any) => m.id)).toEqual(['visible_mark']);

  // Dimmed to 45 % while the user spoke.
  expect(minDim).toBeCloseTo(0.45, 2);
  expect(dimmedShot, 'a capture while listening with the dim layer at 0.45').not.toBeNull();

  const shot = dimmedShot!;
  const crop = inflate(markRect, 140);
  savePng(composite(crop, [
    { png: shot.surf, rect: surface },
    { png: shot.ov, rect: s.overlays[0].bounds },
    { png: shot.hud, rect: s.hud.bounds },
  ]), path.join(SHOTS_DIR, '04-bargein-dimmed.png'));
  // Ink at 45 %: the Ember stroke is blended with white, so pure-Ember pixels mostly vanish.
  const emberDimmed = countColor(shot.ov, s.overlays[0].bounds, inflate(markRect, 30), EMBER, 40, 230);

  report('04-barge', {
    epochBefore: barge.epochBefore, epochAfter: barge.epochAfter, finalEpoch: s.orchestrator.epoch,
    playedMs: barge.playedMs, mockInterrupts: mock.interrupts,
    cancelledJobs: s.orchestrator.cancelledJobs,
    drawLog: s.orchestrator.drawLog,
    dimLog: dimLog.map(([t, v]) => [Math.round(t), Math.round(v * 1000) / 1000]),
    minDimOpacity: minDim,
    dimmedShot: { opacity: shot.opacity, phase: shot.phase },
    fullOpacityEmberPixelsWhileDimmed: emberDimmed,
    scenarioMs: Date.now() - t0,
  });
});

test('swap to mock-vllm: HUD shows grounder vllm, screen-only grounding round-trips over HTTP', async () => {
  const r = await A.hook<{ ok: boolean; profile: string; reason?: string }>('setProfile', 'mock-vllm');
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true, profile: 'mock-vllm' });
  const s1 = await A.state();
  expect(s1.hud.model.profile).toBe('mock-vllm');
  expect(s1.hud.model.providers.grounder).toBe('vllm');
  expect(s1.hud.model.egress).toBe('local');
  const hud = await A.page('hud');
  await expect(hud.locator('#providers')).toContainText('Eyes: vllm');
  await expect(hud.locator('body')).toHaveAttribute('data-profile', 'mock-vllm');
  expect(s1.trace.some((t: any) => t.kind === 'provider_swap' && t.payload.to.grounder === 'vllm')).toBe(true);

  const before = vllm.requests.length;
  await A.hook('runScenario', 'screen-diagram');
  await A.hook('waitForIdle', 20_000);
  const s = await A.state();
  expect(s.scenarioError).toBeNull();
  expect(vllm.requests.length).toBe(before + 1);
  const req = vllm.requests.at(-1)!;
  const body = req.body as any;
  const user = body.messages.find((m: any) => m.role === 'user');
  const parts = Array.isArray(user.content) ? user.content : [];
  const img = parts.find((p: any) => p.type === 'image_url');
  expect(img?.image_url?.url ?? '').toMatch(/^data:image\/png;base64,/);
  expect(JSON.stringify(user.content)).toContain('gradient');

  const g = s.trace.filter((t: any) => t.kind === 'grounding_result' && t.payload.targets?.length).at(-1);
  expect(g.payload.providerId).toBe('vllm');
  const frame = s.lastSnapshot.frame.captureRectGlobalPt;
  expect(rectDelta(frame, surface)).toBe(0);
  const [x1, y1, x2, y2] = GRADIENT_NORM;
  const expected = normToG({ x1, y1, x2, y2 }, frame); // mock server's Qwen bbox_2d (xyxy-norm1000)
  const circle = s.overlays.flatMap((o: any) => o.commands).find((c: any) => c.kind === 'circle' && c.turnEpoch === s.orchestrator.epoch);
  expect(circle).toBeTruthy();
  expect(rectDelta(circle.rect, expected)).toBeLessThanOrEqual(2);
  const geo = Object.values(await A.hook<Record<string, any[]>>('getOverlayGeometry')).flat().find((x: any) => x.id === circle.id);
  const fit = ringFits(geo.shapeBBox, expected);
  expect(fit, JSON.stringify(fit)).toMatchObject({ ok: true });
  report('04-swap', {
    baseUrl: vllm.baseUrl,
    httpRequests: vllm.requests.length,
    model: body.model,
    imageBytesBase64: (img?.image_url?.url ?? '').length,
    rawModelOutput: g.payload.rawModelOutput,
    normBox: g.payload.targets[0].normBox,
    expectedGlobal: expected,
    circleRect: circle.rect,
    circleDeltaPt: rectDelta(circle.rect, expected),
    precision: circle.precision,
    ringFit: fit,
    hudProviders: s1.hud.model.providers,
  });
});

test('export: bundle valid, hashes match, captures non-empty, manifest excludes itself', async () => {
  const res = await A.hook<{ bundleDir: string; manifestPath: string; fileCount: number; valid: boolean }>('exportSession');
  expect(existsSync(res.bundleDir)).toBe(true);
  expect(res.bundleDir.startsWith(A.home)).toBe(true);
  const v = await validateBundle(res.bundleDir);
  expect(v, JSON.stringify(v)).toMatchObject({ valid: true });
  const manifest = JSON.parse(readFileSync(path.join(res.bundleDir, 'manifest.json'), 'utf8'));
  expect(manifest.schemaVersion).toBe(1);
  expect(manifest.files.map((f: any) => f.path)).not.toContain('manifest.json');
  for (const f of manifest.files) {
    const buf = readFileSync(path.join(res.bundleDir, f.path));
    expect(createHash('sha256').update(buf).digest('hex'), f.path).toBe(f.sha256);
    expect(buf.length).toBe(f.bytes);
  }
  const captures = readdirSync(path.join(res.bundleDir, 'captures')).filter((n) => n.endsWith('.png'));
  expect(captures.length).toBeGreaterThan(0);
  expect(manifest.counts.captures).toBe(captures.length);
  expect(manifest.counts.bargeIns).toBeGreaterThanOrEqual(1);
  expect(manifest.profile).toBe('mock-vllm');
  // Every file on disk (except the manifest) is listed.
  const listed = new Set(manifest.files.map((f: any) => f.path));
  const walk = (d: string, rel = ''): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]);
  expect(walk(res.bundleDir).filter((p) => p !== 'manifest.json').every((p) => listed.has(p))).toBe(true);
  // The keyframe of the vLLM turn: frame + ring composited.
  const last = captures.sort().at(-1)!;
  const keyframe = path.join(res.bundleDir, 'captures', last);
  copyFileSync(keyframe, path.join(SHOTS_DIR, '04-export-keyframe.png'));
  const frame = (await A.state()).lastSnapshot.frame.captureRectGlobalPt;
  const ink = countColor(readFileSync(keyframe), frame, inflate(normToG({ x1: 229, y1: 323, x2: 408, y2: 658 }, frame), 90), EMBER, 50);
  expect(ink).toBeGreaterThan(200);
  const transcript = readFileSync(path.join(res.bundleDir, 'transcript.md'), 'utf8');
  expect(transcript).toContain('gradient');
  report('04-export', { bundleDir: res.bundleDir, validate: v, counts: manifest.counts, files: manifest.files.map((f: any) => `${f.kind}:${f.path}:${f.bytes}`), keyframe: last, keyframeInkPixels: ink });
});
