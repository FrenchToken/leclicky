import { describe, expect, it } from 'vitest';
import type { DisplayInfo } from '../../../src/shared/contracts';
import { cssRectToGlobal, cssToGlobal, globalToCss, normBoxToGlobalRect } from '../../../src/shared/coords';
import {
  buildDomFrame,
  buildDomNodes,
  buildViewportMapping,
  geometrySignature,
  parseNodeRef,
  pickDisplay,
  pngSize,
} from '../../../src/context/dom-mapping';
import type { PageGeometry } from '../../../src/context/dom-page-script';
import { PNG } from 'pngjs';

/** Geometry of a Chrome window whose content area is `cssW × cssH` CSS px, with an 87-pt toolbar. */
function geometry(dpr: number, scaleFactor: number, cssW = 1000, cssH = 600, toolbarPt = 87): PageGeometry {
  const zoom = dpr / scaleFactor;
  return {
    dpr,
    vv: { offsetLeft: 0, offsetTop: 0, scale: 1, width: cssW, height: cssH },
    outerWidth: cssW * zoom,
    outerHeight: cssH * zoom + toolbarPt,
    innerWidth: cssW,
    innerHeight: cssH,
    scrollX: 0,
    scrollY: 0,
  };
}

const PRIMARY: DisplayInfo = { id: '1', bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 25, width: 3440, height: 1415 }, scaleFactor: 1, primary: true };
const LEFT: DisplayInfo = { id: '2', bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 25, width: 1920, height: 1055 }, scaleFactor: 1, primary: false };
const RETINA: DisplayInfo = { id: '3', bounds: { x: 600, y: -1117, width: 1728, height: 1117 }, workArea: { x: 600, y: -1092, width: 1728, height: 1092 }, scaleFactor: 2, primary: false };

describe('formula viewport origin (D4) and css → global (D3)', () => {
  const cases: Array<{ zoom: number; scale: number; display: DisplayInfo; win: { x: number; y: number } }> = [];
  for (const zoom of [1, 1.25, 2]) {
    cases.push({ zoom, scale: 1, display: PRIMARY, win: { x: 100, y: 50 } });
    cases.push({ zoom, scale: 1, display: LEFT, win: { x: -1800, y: 80 } });
    cases.push({ zoom, scale: 2, display: RETINA, win: { x: 700, y: -1050 } });
  }

  it.each(cases)('zoom $zoom on display scale $scale at ($win.x, $win.y)', ({ zoom, scale, display, win }) => {
    const g = geometry(zoom * scale, scale);
    const windowBounds = { x: win.x, y: win.y, width: g.outerWidth, height: g.outerHeight };
    const { mapping } = buildViewportMapping({ geometry: g, windowBounds, display, nowMs: 1 });
    expect(mapping.originSource).toBe('formula');
    expect(mapping.verified).toBe(false);
    expect(mapping.pageZoom).toBeCloseTo(zoom, 10);
    // chromeTop = outerHeight − innerHeight × pageZoom = the 87-pt toolbar, no side border on macOS.
    expect(mapping.originGlobalPt.x).toBeCloseTo(win.x, 10);
    expect(mapping.originGlobalPt.y).toBeCloseTo(win.y + 87, 10);
    // A button at CSS (200, 300) 80×40 → GlobalPt.
    const r = cssRectToGlobal({ x: 200, y: 300, width: 80, height: 40 }, mapping);
    expect(r.x).toBeCloseTo(win.x + 200 * zoom, 10);
    expect(r.y).toBeCloseTo(win.y + 87 + 300 * zoom, 10);
    expect(r.width).toBeCloseTo(80 * zoom, 10);
    expect(r.height).toBeCloseTo(40 * zoom, 10);
    // Inverse (D16 CDP click at the mark centre) round-trips.
    const back = globalToCss({ x: r.x + r.width / 2, y: r.y + r.height / 2 }, mapping);
    expect(back.x).toBeCloseTo(240, 9);
    expect(back.y).toBeCloseTo(320, 9);
  });

  it('subtracts symmetric side borders, also at the bottom', () => {
    const g = { ...geometry(1, 1), outerWidth: 1000 + 2 * 4, outerHeight: 600 + 87 + 4 };
    const { mapping } = buildViewportMapping({ geometry: g, windowBounds: { x: 10, y: 20, width: g.outerWidth, height: g.outerHeight }, display: PRIMARY, nowMs: 0 });
    expect(mapping.originGlobalPt).toEqual({ x: 14, y: 20 + 87 });
  });

  it('applies the visual viewport (pinch zoom) offset and scale', () => {
    const g: PageGeometry = { ...geometry(2, 2), vv: { offsetLeft: 100, offsetTop: 50, scale: 2, width: 500, height: 300 } };
    const { mapping } = buildViewportMapping({ geometry: g, windowBounds: { x: 0, y: 0, width: g.outerWidth, height: g.outerHeight }, display: RETINA, nowMs: 0 });
    const p = cssToGlobal({ x: 150, y: 80 }, mapping);
    expect(p).toEqual({ x: (150 - 100) * 2, y: 87 + (80 - 50) * 2 });
  });

  it('uses an AX web-area frame when it agrees with the zoom (verified), and rejects one that does not', () => {
    const g = geometry(1.25, 1);
    const win = { x: 100, y: 50, width: g.outerWidth, height: g.outerHeight };
    const ok = buildViewportMapping({ geometry: g, windowBounds: win, display: PRIMARY, axWebArea: { x: 101, y: 138, width: 1250, height: 750 }, nowMs: 0 });
    expect(ok.mapping).toMatchObject({ originSource: 'ax', verified: true, originGlobalPt: { x: 101, y: 138 }, pageZoom: 1.25 });
    expect(ok.mapping.pageZoomY).toBeUndefined();
    const bad = buildViewportMapping({ geometry: g, windowBounds: win, display: PRIMARY, axWebArea: { x: 0, y: 0, width: 300, height: 200 }, nowMs: 0 });
    expect(bad.mapping.originSource).toBe('formula');
    expect(bad.axRejected).toMatch(/does not match/);
  });

  it('builds the frame from the screenshot size (device px / scaleFactor) and node boxes that round-trip', () => {
    const g = geometry(2.5, 2); // zoom 1.25 on Retina
    const win = { x: 700, y: -1050, width: g.outerWidth, height: g.outerHeight };
    const { mapping } = buildViewportMapping({ geometry: g, windowBounds: win, display: RETINA, nowMs: 0 });
    const frame = buildDomFrame({ frameId: 'f1', display: RETINA, mapping, geometry: g, imageSizePx: { width: 2500, height: 1500 } });
    expect(frame.captureRectGlobalPt).toEqual({ x: 700, y: -1050 + 87, width: 1250, height: 750 });
    expect(frame.displayId).toBe('3');
    const [node] = buildDomNodes([{ i: 7, role: 'button', tag: 'button', text: 'Calculer', x: 200, y: 300, w: 80, h: 40, interactive: true }], mapping, frame);
    expect(node!.nodeRef).toBe('n7');
    expect(node!.globalRect).toEqual({ x: 700 + 250, y: -963 + 375, width: 100, height: 50 });
    expect(node!.normBox).toEqual({ x1: 200, y1: 500, x2: 280, y2: 567 });
    const back = normBoxToGlobalRect(node!.normBox, frame);
    expect(Math.abs(back.x - node!.globalRect.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(back.y - node!.globalRect.y)).toBeLessThanOrEqual(1);
  });

  it('without a screenshot sizes the frame from the visual viewport', () => {
    const g = geometry(1, 1);
    const { mapping } = buildViewportMapping({ geometry: g, windowBounds: { x: 0, y: 0, width: 1000, height: 687 }, display: PRIMARY, nowMs: 0 });
    const f = buildDomFrame({ frameId: 'f', display: PRIMARY, mapping, geometry: g });
    expect(f.imageSizePx).toEqual({ width: 1000, height: 600 });
    expect(f.captureRectGlobalPt).toEqual({ x: 0, y: 87, width: 1000, height: 600 });
  });
});

describe('dom-mapping helpers', () => {
  it('geometry signature ignores scroll but sees zoom and resize', () => {
    const g = geometry(1, 1);
    expect(geometrySignature({ ...g, scrollY: 500 })).toBe(geometrySignature(g));
    expect(geometrySignature({ ...g, dpr: 1.25 })).not.toBe(geometrySignature(g));
    expect(geometrySignature(g, { x: 0, y: 0, width: 1, height: 1 })).not.toBe(geometrySignature(g, { x: 5, y: 0, width: 1, height: 1 }));
  });

  it('picks the display under the window, with a fallback outside Electron', () => {
    expect(pickDisplay({ x: -1500, y: 100, width: 800, height: 600 }, [PRIMARY, LEFT, RETINA], 1).id).toBe('2');
    const fb = pickDisplay({ x: 0, y: 0, width: 10, height: 10 }, [], 2);
    expect(fb).toMatchObject({ id: 'unknown', scaleFactor: 2 });
  });

  it('parses node refs and PNG sizes', () => {
    expect(parseNodeRef('n12')).toBe(12);
    expect(parseNodeRef('x12')).toBeNull();
    const png = PNG.sync.write(Object.assign(new PNG({ width: 7, height: 3 }), {}));
    expect(pngSize(png)).toEqual({ width: 7, height: 3 });
    expect(() => pngSize(Buffer.from('nope'))).toThrow();
  });
});
