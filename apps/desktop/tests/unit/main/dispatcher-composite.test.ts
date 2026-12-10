import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import type { DisplayInfo, OverlayCommand, OverlayRenderMessage } from '../../../src/shared/contracts';
import { compositeLayers, cropLayer, pngSize } from '../../../src/main/composite';
import { OverlayDispatcher } from '../../../src/main/overlay-dispatcher';

// D3 fixtures: primary 3440×1440 @1, secondary at x = −1920, Retina 1728×1117 @2 above (negative y).
const DISPLAYS: DisplayInfo[] = [
  { id: 'p', bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 0, width: 3440, height: 1440 }, scaleFactor: 1, primary: true },
  { id: 'l', bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, primary: false },
  { id: 'r', bounds: { x: 800, y: -1117, width: 1728, height: 1117 }, workArea: { x: 800, y: -1117, width: 1728, height: 1117 }, scaleFactor: 2, primary: false },
];

let n = 0;
const circle = (x: number, y: number, epoch = 1, extra: Partial<OverlayCommand> = {}): OverlayCommand =>
  ({ kind: 'circle', id: `c${++n}`, turnEpoch: epoch, frameId: 'f', ink: 'tutor', precision: 'precise', rect: { x, y, width: 40, height: 20 }, createdAtMs: 0, ...extra }) as OverlayCommand;

function mk() {
  const sent: Array<{ d: string; m: OverlayRenderMessage }> = [];
  const disp = new OverlayDispatcher({ displays: () => DISPLAYS, send: (d, m) => sent.push({ d, m }) });
  return { disp, sent };
}

describe('OverlayDispatcher', () => {
  it('routes to the display containing the geometry, including negative origins', () => {
    const { disp, sent } = mk();
    disp.draw([circle(-1000, 500)]);
    disp.draw([circle(1000, -500)]);
    expect(sent.map((s) => [s.d, s.m.displayOrigin])).toEqual([['l', { x: -1920, y: 0 }], ['r', { x: 800, y: -1117 }]]);
  });

  it('draws a mark crossing a display edge on each touched overlay', () => {
    const { disp, sent } = mk();
    disp.draw([circle(-20, 400)]);
    expect(sent.map((s) => s.d).sort()).toEqual(['l', 'p']);
  });

  it('keeps at most 3 marks: a 4th clears the oldest', () => {
    const { disp, sent } = mk();
    const cmds = [circle(100, 100), circle(200, 100), circle(300, 100), circle(400, 100)];
    for (const c of cmds) disp.draw([c]);
    const clear = sent.find((s) => s.m.type === 'clear')!;
    expect(clear.m.ids).toEqual([cmds[0]!.id]);
    expect(disp.liveCount()).toBe(3);
  });

  it('clears marks of older turns when a new turn draws its first mark', () => {
    const { disp, sent } = mk();
    const old = circle(100, 100, 1);
    disp.draw([old]);
    disp.draw([circle(200, 100, 2)]);
    expect(sent.find((s) => s.m.type === 'clear')!.m.ids).toEqual([old.id]);
  });

  it('tracks renderer reports and resolves waitDrawn', async () => {
    const { disp } = mk();
    const c = circle(100, 100);
    disp.draw([c]);
    const p = disp.waitDrawn([c.id], 1000);
    disp.markState('p', c.id, 'drawn');
    await p;
    disp.markState('p', c.id, 'faded');
    expect(disp.liveCount()).toBe(0);
  });
});

function solid(w: number, h: number, rgba: [number, number, number, number]): Buffer {
  const p = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) p.data.set(rgba, i * 4);
  return PNG.sync.write(p);
}

describe('composite', () => {
  it('blends an overlay layer at its GlobalPt offset, across scale factors', () => {
    // Base frame: 100×50 pt captured at 2× (200×100 px), white, at GlobalPt (10, 20).
    const base = solid(200, 100, [255, 255, 255, 255]);
    // Overlay of a display at (0,0) 200×100 pt captured at 1×: transparent with an opaque red square at pt (30..40, 30..40).
    const ov = new PNG({ width: 200, height: 100 });
    for (let y = 30; y < 40; y++) for (let x = 30; x < 40; x++) ov.data.set([255, 0, 0, 255], (y * 200 + x) * 4);
    const out = PNG.sync.read(compositeLayers(base, { x: 10, y: 20, width: 100, height: 50 }, [{ png: PNG.sync.write(ov), rectGlobalPt: { x: 0, y: 0, width: 200, height: 100 } }]));
    expect(out.width).toBe(200);
    const px = (x: number, y: number) => [...out.data.subarray((y * 200 + x) * 4, (y * 200 + x) * 4 + 4)];
    // GlobalPt (35, 35) → base px ((35−10)×2, (35−20)×2) = (50, 30): red.
    expect(px(50, 30)).toEqual([255, 0, 0, 255]);
    // GlobalPt (60, 45) → px (100, 50): untouched white.
    expect(px(100, 50)).toEqual([255, 255, 255, 255]);
  });

  it('half-transparent ink blends with the frame', () => {
    const base = solid(10, 10, [0, 0, 255, 255]);
    const ov = solid(10, 10, [255, 0, 0, 128]);
    const out = PNG.sync.read(compositeLayers(base, { x: 0, y: 0, width: 10, height: 10 }, [{ png: ov, rectGlobalPt: { x: 0, y: 0, width: 10, height: 10 } }]));
    const [r, g, b, a] = out.data.subarray(5 * 40 + 20, 5 * 40 + 24);
    expect(r).toBeGreaterThan(120);
    expect(b).toBeGreaterThan(120);
    expect(g).toBe(0);
    expect(a).toBe(255);
  });

  it('crops a layer and reads PNG sizes', () => {
    const layer = { png: solid(400, 200, [1, 2, 3, 255]), rectGlobalPt: { x: 100, y: 0, width: 200, height: 100 } };
    const crop = cropLayer(layer, { x: 150, y: 10, width: 50, height: 20 });
    expect(pngSize(crop)).toEqual({ width: 100, height: 40 });
    expect(pngSize(Buffer.from('nope'))).toBeNull();
  });
});
