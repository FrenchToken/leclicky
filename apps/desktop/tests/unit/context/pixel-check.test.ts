import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import type { CoordinateFrame, GlobalRect } from '../../../src/shared/contracts';
import { captureWithOverlayHidden, TestSurfaceSource, type OverlayCaptureControl } from '../../../src/context/capture-sources';
import { StaleFrameError } from '../../../src/context/errors';
import {
  countInkPixels,
  deltaE76,
  hexToRgb,
  inkPixelsInFrame,
  INK_COLOURS,
  markBoxesToImagePx,
  rgbToLab,
} from '../../../src/context/pixel-check';

/** Synthetic PNG: background colour, plus optional filled rects in image px. */
function makePng(w: number, h: number, bg: string, rects: Array<{ x: number; y: number; w: number; h: number; c: string }> = []): Buffer {
  const png = new PNG({ width: w, height: h });
  const fill = (x0: number, y0: number, ww: number, hh: number, hex: string) => {
    const [r, g, b] = hexToRgb(hex);
    for (let y = y0; y < y0 + hh; y++) for (let x = x0; x < x0 + ww; x++) {
      const o = (y * w + x) * 4;
      png.data[o] = r; png.data[o + 1] = g; png.data[o + 2] = b; png.data[o + 3] = 255;
    }
  };
  fill(0, 0, w, h, bg);
  for (const r of rects) fill(r.x, r.y, r.w, r.h, r.c);
  return PNG.sync.write(png);
}

const FRAME_1X: CoordinateFrame = { frameId: 'f', displayId: '1', captureRectGlobalPt: { x: 100, y: 50, width: 200, height: 100 }, imageSizePx: { width: 200, height: 100 }, scaleFactor: 1 };
const FRAME_2X: CoordinateFrame = { ...FRAME_1X, imageSizePx: { width: 400, height: 200 }, scaleFactor: 2 };

describe('ΔE and ink colours', () => {
  it('computes CIE76 distances: identical 0, near-ink small, far colours large', () => {
    const tutor = rgbToLab(...hexToRgb(INK_COLOURS.tutor));
    expect(deltaE76(tutor, tutor)).toBe(0);
    expect(deltaE76(tutor, rgbToLab(0xea, 0x5c, 0x10))).toBeLessThan(12);
    expect(deltaE76(tutor, rgbToLab(255, 255, 255))).toBeGreaterThan(50);
    expect(rgbToLab(255, 255, 255)[0]).toBeCloseTo(100, 1);
  });
});

describe('markBoxesToImagePx', () => {
  it('maps GlobalPt boxes through captureRectGlobalPt, pads and clips', () => {
    expect(markBoxesToImagePx([{ x: 120, y: 60, width: 10, height: 10 }], FRAME_1X, 0)).toEqual([{ x: 20, y: 10, width: 10, height: 10 }]);
    expect(markBoxesToImagePx([{ x: 120, y: 60, width: 10, height: 10 }], FRAME_2X, 0)).toEqual([{ x: 40, y: 20, width: 20, height: 20 }]);
    expect(markBoxesToImagePx([{ x: 90, y: 40, width: 20, height: 20 }], FRAME_1X, 2)).toEqual([{ x: 0, y: 0, width: 12, height: 12 }]);
    expect(markBoxesToImagePx([{ x: 1000, y: 1000, width: 5, height: 5 }], FRAME_1X)).toEqual([]);
  });
});

describe('D5 pixel check', () => {
  const mark: GlobalRect = { x: 140, y: 70, width: 40, height: 40 };

  it('finds no ink in a clean frame', () => {
    expect(inkPixelsInFrame(makePng(200, 100, '#FFFFFF'), FRAME_1X, [mark])).toBe(0);
  });

  it.each(Object.entries(INK_COLOURS))('detects %s ink inside a live mark', (_name, hex) => {
    const png = makePng(200, 100, '#FFFFFF', [{ x: 50, y: 30, w: 4, h: 3, c: hex }]);
    expect(inkPixelsInFrame(png, FRAME_1X, [mark])).toBe(12);
  });

  it('ignores ink outside every live mark, and when there is no mark', () => {
    const png = makePng(200, 100, '#FFFFFF', [{ x: 5, y: 5, w: 4, h: 4, c: INK_COLOURS.tutor }]);
    expect(inkPixelsInFrame(png, FRAME_1X, [mark])).toBe(0);
    expect(inkPixelsInFrame(makePng(200, 100, INK_COLOURS.tutor), FRAME_1X, [])).toBe(0);
  });

  it('works on a 2× frame and counts overlapping boxes once', () => {
    const png = makePng(400, 200, '#20242C', [{ x: 100, y: 60, w: 10, h: 10, c: INK_COLOURS.user }]);
    expect(inkPixelsInFrame(png, FRAME_2X, [mark, mark])).toBe(100);
  });

  it('countInkPixels skips transparent pixels', () => {
    const data = new Uint8Array([0xe8, 0x59, 0x0c, 0, 0xe8, 0x59, 0x0c, 255]);
    expect(countInkPixels(data, 2, 1, [{ x: 0, y: 0, width: 2, height: 1 }])).toBe(1);
  });
});

function fakeOverlay(boxes: GlobalRect[]) {
  const calls: Array<0 | 1> = [];
  const control: OverlayCaptureControl = {
    async setOpacityAndWait(v) { calls.push(v); },
    liveMarkBoxes: () => boxes,
  };
  return { control, calls };
}

describe('captureWithOverlayHidden (D5 sequence)', () => {
  const mark: GlobalRect = { x: 140, y: 70, width: 40, height: 40 };
  const clean = makePng(200, 100, '#FFFFFF');
  const dirty = makePng(200, 100, '#FFFFFF', [{ x: 50, y: 30, w: 10, h: 10, c: INK_COLOURS.tutor }]);

  it('hides, captures, restores and returns a clean frame', async () => {
    const { control, calls } = fakeOverlay([mark]);
    const order: string[] = [];
    const shot = await captureWithOverlayHidden('test-surface', {
      ...control,
      async setOpacityAndWait(v) { order.push(`opacity:${v}`); await control.setOpacityAndWait(v); },
    }, async () => { order.push('grab'); return { png: clean, frame: FRAME_1X }; });
    expect(shot.png).toBe(clean);
    expect(order).toEqual(['opacity:0', 'grab', 'opacity:1']);
    expect(calls).toEqual([0, 1]);
  });

  it('retries once when ink is still visible, then succeeds', async () => {
    const { control, calls } = fakeOverlay([mark]);
    let n = 0;
    const shot = await captureWithOverlayHidden('desktop-capturer', control, async () => ({ png: n++ === 0 ? dirty : clean, frame: FRAME_1X }));
    expect(shot.png).toBe(clean);
    expect(calls).toEqual([0, 1, 0, 1]);
  });

  it('withholds the frame with StaleFrameError after the retry', async () => {
    const { control, calls } = fakeOverlay([mark]);
    const err = await captureWithOverlayHidden('desktop-capturer', control, async () => ({ png: dirty, frame: FRAME_1X })).catch((e) => e);
    expect(err).toBeInstanceOf(StaleFrameError);
    expect(err.code).toBe('stale');
    expect(err.inkPixels).toBe(100);
    expect(calls).toEqual([0, 1, 0, 1]);
  });

  it('restores opacity even when the grab throws', async () => {
    const { control, calls } = fakeOverlay([mark]);
    await expect(captureWithOverlayHidden('test-surface', control, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(calls).toEqual([0, 1]);
  });
});

describe('TestSurfaceSource', () => {
  it('builds the frame from the window bounds and PNG size', async () => {
    const png = makePng(240, 160, '#FFFFFF');
    const { control } = fakeOverlay([]);
    const src = new TestSurfaceSource(
      () => ({ capture: async () => ({ png, boundsGlobalPt: { x: 200, y: 100, width: 120, height: 80 } }) }),
      () => [{ id: '9', bounds: { x: 0, y: 0, width: 1728, height: 1117 }, workArea: { x: 0, y: 0, width: 1728, height: 1117 }, scaleFactor: 2, primary: true }],
      () => control,
    );
    const { frame } = await src.capture();
    expect(frame).toMatchObject({ displayId: '9', captureRectGlobalPt: { x: 200, y: 100, width: 120, height: 80 }, imageSizePx: { width: 240, height: 160 }, scaleFactor: 2 });
  });
});
