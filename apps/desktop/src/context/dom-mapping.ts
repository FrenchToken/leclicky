// Pure DOM geometry helpers (D3, D4): viewport mapping, frame and node boxes. No CDP, no Electron.
import type { CoordinateFrame, DisplayInfo, DomNodeBox, GlobalRect, ViewportMapping } from '../shared/contracts';
import {
  buildFormulaViewportMapping,
  computePageZoom,
  cssRectToGlobal,
  displayForRect,
  globalRectToNormBox,
} from '../shared/coords';
import type { PageGeometry, PageNode } from './dom-page-script';

/** AX zoom more than this far from the formula zoom is treated as a wrong AX element. */
export const AX_ZOOM_TOLERANCE = 0.1;

export interface MappingInput {
  geometry: PageGeometry;
  windowBounds: GlobalRect;
  display: Pick<DisplayInfo, 'scaleFactor'>;
  /** AXWebArea frame in GlobalPt from the native helper, when available. */
  axWebArea?: GlobalRect;
  nowMs: number;
}

export interface MappingResult {
  mapping: ViewportMapping;
  /** Why AX was not used, when it was offered. */
  axRejected?: string;
}

/**
 * D4. With an AX web-area frame, the origin is measured and the DIP-per-CSS ratio is measured per axis
 * (verified:true). Otherwise the formula origin: chromeTop = outerHeight − innerHeight × pageZoom − borderBottom,
 * where borderBottom equals the side border (0 on macOS), verified:false.
 */
export function buildViewportMapping(input: MappingInput): MappingResult {
  const g = input.geometry;
  const pageZoom = computePageZoom(g.dpr, input.display.scaleFactor);
  const vv = { offsetLeft: g.vv.offsetLeft, offsetTop: g.vv.offsetTop, scale: g.vv.scale };
  let axRejected: string | undefined;
  const ax = input.axWebArea;
  if (ax && g.innerWidth > 0 && g.innerHeight > 0) {
    const zx = ax.width / g.innerWidth;
    const zy = ax.height / g.innerHeight;
    if (Math.abs(zx - pageZoom) / pageZoom <= AX_ZOOM_TOLERANCE && Math.abs(zy - pageZoom) / pageZoom <= AX_ZOOM_TOLERANCE) {
      return {
        mapping: {
          originGlobalPt: { x: ax.x, y: ax.y },
          originSource: 'ax',
          pageZoom: zx,
          ...(Math.abs(zy - zx) > 1e-6 ? { pageZoomY: zy } : {}),
          visualViewport: vv,
          computedAtMs: input.nowMs,
          verified: true,
        },
      };
    }
    axRejected = `AX web area ${ax.width}x${ax.height} does not match viewport ${g.innerWidth}x${g.innerHeight} at zoom ${pageZoom.toFixed(3)}`;
  }
  const side = Math.max(0, (g.outerWidth - g.innerWidth * pageZoom) / 2);
  const mapping = buildFormulaViewportMapping({
    windowBounds: input.windowBounds,
    outerWidth: g.outerWidth,
    outerHeight: g.outerHeight,
    innerWidth: g.innerWidth,
    innerHeight: g.innerHeight,
    pageZoom,
    borderBottom: side,
    visualViewport: vv,
    computedAtMs: input.nowMs,
  });
  return axRejected ? { mapping, axRejected } : { mapping };
}

/** Everything that changes the CSS→GlobalPt transform. Scroll is excluded (it moves nodes, not the transform). */
export function geometrySignature(g: PageGeometry, windowBounds?: GlobalRect): string {
  const r = (n: number) => Math.round(n * 1000) / 1000;
  const parts = [g.dpr, g.vv.scale, g.vv.offsetLeft, g.vv.offsetTop, g.outerWidth, g.outerHeight, g.innerWidth, g.innerHeight];
  if (windowBounds) parts.push(windowBounds.x, windowBounds.y, windowBounds.width, windowBounds.height);
  return parts.map(r).join(',');
}

export function pickDisplay(windowBounds: GlobalRect, displays: readonly DisplayInfo[], dprFallback: number): DisplayInfo {
  const d = displays.length ? displayForRect(windowBounds, displays) : undefined;
  if (d) return d;
  // No display list (plain Node): assume page zoom 1, so scaleFactor = devicePixelRatio.
  return {
    id: 'unknown',
    bounds: { ...windowBounds },
    workArea: { ...windowBounds },
    scaleFactor: dprFallback > 0 ? dprFallback : 1,
    primary: true,
  };
}

/**
 * Frame of a DOM snapshot = the viewport in GlobalPt. With a screenshot, its size comes from the image
 * (device px / scaleFactor); without one, from the visual viewport.
 */
export function buildDomFrame(args: {
  frameId: string;
  display: DisplayInfo;
  mapping: ViewportMapping;
  geometry: PageGeometry;
  imageSizePx?: { width: number; height: number };
}): CoordinateFrame {
  const { mapping, geometry: g, display } = args;
  const zx = mapping.pageZoom * g.vv.scale;
  const zy = (mapping.pageZoomY ?? mapping.pageZoom) * g.vv.scale;
  const imageSizePx = args.imageSizePx ?? {
    width: Math.round(g.vv.width * zx * display.scaleFactor),
    height: Math.round(g.vv.height * zy * display.scaleFactor),
  };
  const width = args.imageSizePx ? imageSizePx.width / display.scaleFactor : g.vv.width * zx;
  const height = args.imageSizePx ? imageSizePx.height / display.scaleFactor : g.vv.height * zy;
  return {
    frameId: args.frameId,
    displayId: display.id,
    captureRectGlobalPt: { x: mapping.originGlobalPt.x, y: mapping.originGlobalPt.y, width, height },
    imageSizePx,
    scaleFactor: display.scaleFactor,
  };
}

export function nodeRefOf(i: number): string {
  return `n${i}`;
}

export function parseNodeRef(ref: string): number | null {
  const m = /^n(\d+)$/.exec(ref);
  return m ? Number(m[1]) : null;
}

export function buildDomNodes(nodes: readonly PageNode[], mapping: ViewportMapping, frame: CoordinateFrame): DomNodeBox[] {
  return nodes.map((n) => {
    const cssRect: GlobalRect = { x: n.x, y: n.y, width: n.w, height: n.h };
    const globalRect = cssRectToGlobal(cssRect, mapping);
    return {
      nodeRef: nodeRefOf(n.i),
      role: n.role,
      tag: n.tag,
      text: n.text,
      cssRect,
      globalRect,
      normBox: globalRectToNormBox(globalRect, frame),
      interactive: n.interactive,
    };
  });
}

/** Reads width/height from a PNG IHDR chunk without decoding. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('pngSize: not a PNG');
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}
