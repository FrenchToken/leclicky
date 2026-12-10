import { describe, expect, it } from 'vitest';
import type { CoordinateFrame, DisplayInfo, OverlayCommand, ViewportMapping } from '../../../src/shared/contracts';
import {
  buildFormulaViewportMapping,
  computeFormulaViewportOrigin,
  computePageZoom,
  convertBbox,
  cssRectToGlobal,
  cssToGlobal,
  displayForPoint,
  displayForRect,
  displaysForCommand,
  displaysForRect,
  globalRectToNormBox,
  globalRectToOverlayLocal,
  globalToCss,
  globalToNorm,
  globalToOverlayLocal,
  imagePxToNorm,
  normBoxToGlobalRect,
  normToGlobal,
  toValidNormBox,
  validateNormBox,
} from '../../../src/shared/coords';

// SPEC §G.3 fixtures: primary 3440×1440 @1, secondary 1920×1080 @1 at x = −1920,
// Retina 1728×1117 @2 above the primary (negative y).
const PRIMARY: DisplayInfo = {
  id: 'primary', primary: true, scaleFactor: 1,
  bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 25, width: 3440, height: 1415 },
};
const SECONDARY: DisplayInfo = {
  id: 'secondary', primary: false, scaleFactor: 1,
  bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 },
};
const RETINA: DisplayInfo = {
  id: 'retina', primary: false, scaleFactor: 2,
  bounds: { x: 0, y: -1117, width: 1728, height: 1117 }, workArea: { x: 0, y: -1117, width: 1728, height: 1117 },
};
const DISPLAYS = [PRIMARY, SECONDARY, RETINA];

const frameFor = (d: DisplayInfo): CoordinateFrame => ({
  frameId: `frame-${d.id}`,
  displayId: d.id,
  captureRectGlobalPt: d.bounds,
  imageSizePx: { width: d.bounds.width * d.scaleFactor, height: d.bounds.height * d.scaleFactor },
  scaleFactor: d.scaleFactor,
});

describe('Norm1000 ↔ GlobalPt (D5)', () => {
  it('maps norm to global through captureRectGlobalPt on each fixture display', () => {
    expect(normToGlobal({ x: 500, y: 500 }, frameFor(PRIMARY))).toEqual({ x: 1720, y: 720 });
    expect(normToGlobal({ x: 0, y: 0 }, frameFor(SECONDARY))).toEqual({ x: -1920, y: 0 });
    expect(normToGlobal({ x: 1000, y: 1000 }, frameFor(SECONDARY))).toEqual({ x: 0, y: 1080 });
    expect(normToGlobal({ x: 500, y: 500 }, frameFor(RETINA))).toEqual({ x: 864, y: -558.5 });
  });

  it('never multiplies by scaleFactor', () => {
    const f = frameFor(RETINA);
    const same = normToGlobal({ x: 250, y: 750 }, { ...f, scaleFactor: 1 });
    expect(normToGlobal({ x: 250, y: 750 }, f)).toEqual(same);
    expect(same).toEqual({ x: 432, y: -1117 + 0.75 * 1117 });
  });

  it('inverts with rounding and clamping', () => {
    const f = frameFor(RETINA);
    expect(globalToNorm({ x: 864, y: -558.5 }, f)).toEqual({ x: 500, y: 500 });
    expect(globalToNorm({ x: 432.4, y: -837.75 }, f)).toEqual({ x: 250, y: 250 });
    expect(globalToNorm({ x: -50, y: 5000 }, f)).toEqual({ x: 0, y: 1000 });
    for (const d of DISPLAYS) {
      const fr = frameFor(d);
      const g = normToGlobal({ x: 123, y: 877 }, fr);
      expect(globalToNorm(g, fr)).toEqual({ x: 123, y: 877 });
    }
  });

  it('maps boxes both ways on a partial capture rect (DOM viewport frame)', () => {
    const f: CoordinateFrame = {
      frameId: 'vp', displayId: 'secondary',
      captureRectGlobalPt: { x: -1800, y: 187, width: 1200, height: 700 },
      imageSizePx: { width: 1200, height: 700 }, scaleFactor: 1,
    };
    const rect = normBoxToGlobalRect({ x1: 100, y1: 200, x2: 300, y2: 400 }, f);
    expect(rect).toEqual({ x: -1680, y: 327, width: 240, height: 140 });
    expect(globalRectToNormBox(rect, f)).toEqual({ x1: 100, y1: 200, x2: 300, y2: 400 });
  });

  it('rejects a zero-size frame', () => {
    expect(() => globalToNorm({ x: 0, y: 0 }, { ...frameFor(PRIMARY), captureRectGlobalPt: { x: 0, y: 0, width: 0, height: 10 } })).toThrow();
  });
});

describe('ImagePx → Norm1000', () => {
  it('scales by image size, independent per axis', () => {
    expect(imagePxToNorm({ x: 1728, y: 1117 }, { width: 3456, height: 2234 })).toEqual({ x: 500, y: 500 });
    expect(imagePxToNorm({ x: 0, y: 2234 }, { width: 3456, height: 2234 })).toEqual({ x: 0, y: 1000 });
    expect(imagePxToNorm({ x: 860, y: 0 }, { width: 3440, height: 1440 })).toEqual({ x: 250, y: 0 });
  });
  it('rejects an empty image', () => {
    expect(() => imagePxToNorm({ x: 1, y: 1 }, { width: 0, height: 10 })).toThrow();
  });
});

describe('CssPx → GlobalPt (D3, D4)', () => {
  const TOOLBAR = 87; // Chrome top chrome height in DIP (tabs + toolbar)
  const cases = [
    { display: PRIMARY, windowBounds: { x: 200, y: 100, width: 1200, height: 800 } },
    { display: SECONDARY, windowBounds: { x: -1800, y: 100, width: 1200, height: 800 } },
    { display: RETINA, windowBounds: { x: 100, y: -1000, width: 1200, height: 800 } },
  ];
  const zooms = [1.0, 1.25, 2.0];

  for (const { display, windowBounds } of cases) {
    for (const zoom of zooms) {
      it(`display ${display.id} (scale ${display.scaleFactor}) at page zoom ${zoom}`, () => {
        const dpr = display.scaleFactor * zoom; // what the page reports
        const pageZoom = computePageZoom(dpr, display.scaleFactor);
        expect(pageZoom).toBeCloseTo(zoom, 12);

        const innerWidth = windowBounds.width / zoom;
        const innerHeight = (windowBounds.height - TOOLBAR) / zoom;
        const o = computeFormulaViewportOrigin({
          windowBounds, outerWidth: windowBounds.width, outerHeight: windowBounds.height,
          innerWidth, innerHeight, pageZoom,
        });
        expect(o.border).toBeCloseTo(0, 9);
        expect(o.chromeTop).toBeCloseTo(TOOLBAR, 9);
        expect(o.origin.x).toBeCloseTo(windowBounds.x, 9);
        expect(o.origin.y).toBeCloseTo(windowBounds.y + TOOLBAR, 9);

        const vm = buildFormulaViewportMapping({
          windowBounds, outerWidth: windowBounds.width, outerHeight: windowBounds.height,
          innerWidth, innerHeight, pageZoom,
          visualViewport: { offsetLeft: 0, offsetTop: 0, scale: 1 }, computedAtMs: 1,
        });
        expect(vm.originSource).toBe('formula');
        expect(vm.verified).toBe(false);

        const g = cssToGlobal({ x: 100, y: 50 }, vm);
        expect(g.x).toBeCloseTo(windowBounds.x + 100 * zoom, 9);
        expect(g.y).toBeCloseTo(windowBounds.y + TOOLBAR + 50 * zoom, 9);

        const back = globalToCss(g, vm);
        expect(back.x).toBeCloseTo(100, 9);
        expect(back.y).toBeCloseTo(50, 9);

        const r = cssRectToGlobal({ x: 10, y: 20, width: 80, height: 30 }, vm);
        expect(r.width).toBeCloseTo(80 * zoom, 9);
        expect(r.height).toBeCloseTo(30 * zoom, 9);
      });
    }
  }

  it('applies the visual viewport (pinch zoom and offset)', () => {
    const vm: ViewportMapping = {
      originGlobalPt: { x: 100, y: 200 }, originSource: 'formula', pageZoom: 1.25,
      visualViewport: { offsetLeft: 40, offsetTop: 10, scale: 1.5 }, computedAtMs: 0, verified: false,
    };
    // gx = 100 + (240 − 40) × 1.5 × 1.25 = 475 ; gy = 200 + (110 − 10) × 1.5 × 1.25 = 387.5
    expect(cssToGlobal({ x: 240, y: 110 }, vm)).toEqual({ x: 475, y: 387.5 });
    expect(globalToCss({ x: 475, y: 387.5 }, vm)).toEqual({ x: 240, y: 110 });
  });

  it('uses a measured per-axis ratio when present', () => {
    const vm: ViewportMapping = {
      originGlobalPt: { x: 0, y: 0 }, originSource: 'fiducial', pageZoom: 1.25, pageZoomY: 1.24,
      visualViewport: { offsetLeft: 0, offsetTop: 0, scale: 1 }, computedAtMs: 0, verified: true,
    };
    expect(cssToGlobal({ x: 100, y: 100 }, vm)).toEqual({ x: 125, y: 124 });
  });

  it('includes side borders and the optional bottom border in the formula origin', () => {
    const o = computeFormulaViewportOrigin({
      windowBounds: { x: -1800, y: 100, width: 1202, height: 800 },
      outerWidth: 1202, outerHeight: 800, innerWidth: 960, innerHeight: 568, pageZoom: 1.25, borderBottom: 1,
    });
    expect(o.border).toBe(1); // (1202 − 960 × 1.25) / 2
    expect(o.chromeTop).toBe(89); // 800 − 568 × 1.25 − 1
    expect(o.origin).toEqual({ x: -1799, y: 189 });
  });
});

describe('GlobalPt → OverlayLocal', () => {
  it('subtracts the display origin, negative origins included', () => {
    expect(globalToOverlayLocal({ x: -1000, y: 50 }, SECONDARY.bounds)).toEqual({ x: 920, y: 50 });
    expect(globalToOverlayLocal({ x: 864, y: -558.5 }, RETINA.bounds)).toEqual({ x: 864, y: 558.5 });
    expect(globalToOverlayLocal({ x: 10, y: 20 }, PRIMARY.bounds)).toEqual({ x: 10, y: 20 });
    expect(globalRectToOverlayLocal({ x: -100, y: -100, width: 50, height: 60 }, RETINA.bounds)).toEqual({
      x: -100, y: 1017, width: 50, height: 60,
    });
  });
});

describe('bbox conventions → NormBox (D13)', () => {
  const expected = { x1: 100, y1: 200, x2: 300, y2: 400 };
  const raw: Record<string, number[]> = {
    'xyxy-norm1000': [100, 200, 300, 400],
    'xywh-norm1000': [100, 200, 200, 200],
    'yxyx-norm1000': [200, 100, 400, 300],
    'xyxy-abs-px': [200, 200, 600, 400], // image 2000 × 1000
    'xyxy-rel01': [0.1, 0.2, 0.3, 0.4],
  };
  for (const [conv, values] of Object.entries(raw)) {
    it(conv, () => {
      const box = convertBbox(values, conv as never, { width: 2000, height: 1000 });
      expect(box.x1).toBeCloseTo(expected.x1, 9);
      expect(box.y1).toBeCloseTo(expected.y1, 9);
      expect(box.x2).toBeCloseTo(expected.x2, 9);
      expect(box.y2).toBeCloseTo(expected.y2, 9);
      expect(toValidNormBox(values, conv as never, { width: 2000, height: 1000 })).toEqual({ ok: true, box: expected });
    });
  }
  it('requires the image size for xyxy-abs-px', () => {
    expect(() => convertBbox([1, 2, 3, 4], 'xyxy-abs-px')).toThrow(/imageSizePx/);
  });
  it('rejects wrong arity and non-finite values', () => {
    expect(() => convertBbox([1, 2, 3], 'xyxy-norm1000')).toThrow();
    expect(() => convertBbox([1, 2, 3, Number.NaN], 'xyxy-norm1000')).toThrow();
    expect(toValidNormBox([1, 2, 3], 'xyxy-norm1000')).toEqual({ ok: false, reason: 'non-finite' });
  });
  it('the same numbers give the transposed box under yxyx (order matters, D13)', () => {
    expect(convertBbox([400, 100, 450, 300], 'xyxy-norm1000')).toEqual({ x1: 400, y1: 100, x2: 450, y2: 300 });
    expect(convertBbox([400, 100, 450, 300], 'yxyx-norm1000')).toEqual({ x1: 100, y1: 400, x2: 300, y2: 450 });
  });
});

describe('validateNormBox (D3)', () => {
  it('rejects inverted boxes before clamping', () => {
    expect(validateNormBox({ x1: 300, y1: 100, x2: 200, y2: 400 })).toEqual({ ok: false, reason: 'inverted' });
    expect(validateNormBox({ x1: 100, y1: 400, x2: 200, y2: 300 })).toEqual({ ok: false, reason: 'inverted' });
    // inverted even though clamping would make it look valid
    expect(validateNormBox({ x1: 1200, y1: 100, x2: 1100, y2: 400 })).toEqual({ ok: false, reason: 'inverted' });
  });
  it('rejects zero area', () => {
    expect(validateNormBox({ x1: 100, y1: 100, x2: 100, y2: 400 })).toEqual({ ok: false, reason: 'inverted' });
    expect(validateNormBox({ x1: 100, y1: 100, x2: 400, y2: 100 })).toEqual({ ok: false, reason: 'inverted' });
  });
  it('rejects boxes over 90 % of the frame', () => {
    expect(validateNormBox({ x1: 0, y1: 0, x2: 1000, y2: 950 })).toEqual({ ok: false, reason: 'too-large' });
    expect(validateNormBox({ x1: -100, y1: -100, x2: 1100, y2: 1100 })).toEqual({ ok: false, reason: 'too-large' });
    expect(validateNormBox({ x1: 0, y1: 0, x2: 1000, y2: 900 }).ok).toBe(true); // exactly 90 %
  });
  it('clamps and rounds', () => {
    expect(validateNormBox({ x1: -20, y1: 10.4, x2: 500.6, y2: 1010 })).toEqual({
      ok: true, box: { x1: 0, y1: 10, x2: 501, y2: 1000 },
    });
  });
  it('rejects a box fully outside the frame and non-finite values', () => {
    expect(validateNormBox({ x1: 1100, y1: 1100, x2: 1200, y2: 1200 })).toEqual({ ok: false, reason: 'outside-frame' });
    expect(validateNormBox({ x1: Number.NaN, y1: 0, x2: 10, y2: 10 })).toEqual({ ok: false, reason: 'non-finite' });
  });
});

describe('display routing (G.3)', () => {
  it('finds the display containing a point, including negative origins', () => {
    expect(displayForPoint({ x: -5, y: 10 }, DISPLAYS)?.id).toBe('secondary');
    expect(displayForPoint({ x: 5, y: 10 }, DISPLAYS)?.id).toBe('primary');
    expect(displayForPoint({ x: 10, y: -10 }, DISPLAYS)?.id).toBe('retina');
    expect(displayForPoint({ x: 0, y: 0 }, DISPLAYS)?.id).toBe('primary'); // shared edges are half-open
  });
  it('falls back to the nearest display in a gap', () => {
    expect(displayForPoint({ x: 3000, y: -10 }, DISPLAYS)?.id).toBe('primary');
    expect(displayForPoint({ x: -100, y: -100 }, DISPLAYS)?.id).toBeDefined();
    expect(displayForPoint({ x: 0, y: 0 }, [])).toBeUndefined();
  });
  it('routes a rect by its centre and lists every touched display', () => {
    const crossing = { x: -50, y: 100, width: 100, height: 50 };
    expect(displayForRect(crossing, DISPLAYS)?.id).toBe('primary'); // centre at x = 0
    expect(displaysForRect(crossing, DISPLAYS).map((d) => d.id).sort()).toEqual(['primary', 'secondary']);
    const corner = { x: -20, y: -20, width: 40, height: 40 };
    expect(displaysForRect(corner, DISPLAYS).map((d) => d.id).sort()).toEqual(['primary', 'retina', 'secondary']);
  });
  it('routes commands: clear to all, pointer to its owner, circle to touched displays', () => {
    const base = { turnEpoch: 1, frameId: 'f', ink: 'tutor' as const, precision: 'precise' as const, createdAtMs: 0 };
    const clear: OverlayCommand = { kind: 'clear', id: 'c', turnEpoch: 1, createdAtMs: 0 };
    const pointer: OverlayCommand = { ...base, id: 'p', kind: 'pointer', at: { x: -5, y: 10 } };
    const circle: OverlayCommand = { ...base, id: 'o', kind: 'circle', rect: { x: -30, y: 300, width: 60, height: 40 } };
    const arrow: OverlayCommand = { ...base, id: 'a', kind: 'arrow', from: { x: 100, y: -200 }, to: { x: 300, y: 300 } };
    expect(displaysForCommand(clear, DISPLAYS)).toHaveLength(3);
    expect(displaysForCommand(pointer, DISPLAYS).map((d) => d.id)).toEqual(['secondary']);
    expect(displaysForCommand(circle, DISPLAYS).map((d) => d.id).sort()).toEqual(['primary', 'secondary']);
    expect(displaysForCommand(arrow, DISPLAYS).map((d) => d.id).sort()).toEqual(['primary', 'retina']);
    // padding pulls a mark near an edge onto the neighbour too
    const nearEdge: OverlayCommand = { ...base, id: 'n', kind: 'circle', rect: { x: 4, y: 300, width: 60, height: 40 } };
    expect(displaysForCommand(nearEdge, DISPLAYS).map((d) => d.id)).toEqual(['primary']);
    expect(displaysForCommand(nearEdge, DISPLAYS, 8).map((d) => d.id).sort()).toEqual(['primary', 'secondary']);
  });
});
