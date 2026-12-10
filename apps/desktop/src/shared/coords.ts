// Pure coordinate transforms of SPEC §D.3 (decisions D3, D4, D5).
// No Electron, no Node imports: this file is safe in main, preload and renderers.
//
// Spaces: GlobalPt (Electron DIP, primary top-left (0,0), y down, negatives allowed)
//         Norm1000 (0..1000 per frame) · ImagePx · CssPx · OverlayLocal (DIP per display).

import type {
  BboxConvention,
  CoordinateFrame,
  DisplayInfo,
  GlobalPoint,
  GlobalRect,
  NormBox,
  NormPoint,
  OverlayCommand,
  ViewportMapping,
} from './contracts';

export const NORM_MAX = 1000;
/** D3: a box covering more than this fraction of the frame is rejected. */
export const MAX_BOX_AREA_FRACTION = 0.9;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

// ── Basic rect helpers ─────────────────────────────────────

export function rectCenter(r: GlobalRect): GlobalPoint {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

export function rectContainsPoint(r: GlobalRect, p: GlobalPoint): boolean {
  // Half-open on the right/bottom edge so adjacent displays never both claim a point.
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

export function rectsIntersect(a: GlobalRect, b: GlobalRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function boundsOfPoints(points: GlobalPoint[]): GlobalRect {
  if (points.length === 0) throw new Error('boundsOfPoints: empty point list');
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function unionRects(rects: GlobalRect[]): GlobalRect {
  return boundsOfPoints(rects.flatMap((r) => [{ x: r.x, y: r.y }, { x: r.x + r.width, y: r.y + r.height }]));
}

// ── Norm1000 ↔ GlobalPt (D5: via captureRectGlobalPt, never via scaleFactor) ──

export function normToGlobal(norm: NormPoint, frame: CoordinateFrame): GlobalPoint {
  const c = frame.captureRectGlobalPt;
  return { x: c.x + (norm.x / NORM_MAX) * c.width, y: c.y + (norm.y / NORM_MAX) * c.height };
}

/** Inverse of normToGlobal, rounded to integers and clamped to [0, 1000]. */
export function globalToNorm(pt: GlobalPoint, frame: CoordinateFrame): NormPoint {
  const c = frame.captureRectGlobalPt;
  if (c.width <= 0 || c.height <= 0) throw new Error('globalToNorm: frame has zero size');
  return {
    x: clamp(Math.round(((pt.x - c.x) / c.width) * NORM_MAX), 0, NORM_MAX),
    y: clamp(Math.round(((pt.y - c.y) / c.height) * NORM_MAX), 0, NORM_MAX),
  };
}

export function normBoxToGlobalRect(box: NormBox, frame: CoordinateFrame): GlobalRect {
  const p1 = normToGlobal({ x: box.x1, y: box.y1 }, frame);
  const p2 = normToGlobal({ x: box.x2, y: box.y2 }, frame);
  return { x: p1.x, y: p1.y, width: p2.x - p1.x, height: p2.y - p1.y };
}

export function globalRectToNormBox(rect: GlobalRect, frame: CoordinateFrame): NormBox {
  const p1 = globalToNorm({ x: rect.x, y: rect.y }, frame);
  const p2 = globalToNorm({ x: rect.x + rect.width, y: rect.y + rect.height }, frame);
  return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
}

// ── ImagePx → Norm1000 ─────────────────────────────────────

/** nx = px / imageWidth × 1000 (not rounded; validateNormBox rounds). */
export function imagePxToNorm(px: { x: number; y: number }, imageSize: { width: number; height: number }): NormPoint {
  if (imageSize.width <= 0 || imageSize.height <= 0) throw new Error('imagePxToNorm: image has zero size');
  return { x: (px.x / imageSize.width) * NORM_MAX, y: (px.y / imageSize.height) * NORM_MAX };
}

// ── CssPx → GlobalPt (D3, D4) ──────────────────────────────

/** pageZoom = devicePixelRatio / display.scaleFactor (DIP per CSS px). */
export function computePageZoom(devicePixelRatio: number, displayScaleFactor: number): number {
  if (displayScaleFactor <= 0) throw new Error('computePageZoom: scaleFactor must be > 0');
  return devicePixelRatio / displayScaleFactor;
}

/**
 * gx = origin.x + (cssX − visualViewport.offsetLeft) × visualViewport.scale × pageZoom
 * gy = origin.y + (cssY − visualViewport.offsetTop)  × visualViewport.scale × (pageZoomY ?? pageZoom)
 */
export function cssToGlobal(css: { x: number; y: number }, vm: ViewportMapping): GlobalPoint {
  const zx = vm.pageZoom;
  const zy = vm.pageZoomY ?? vm.pageZoom;
  const vv = vm.visualViewport;
  return {
    x: vm.originGlobalPt.x + (css.x - vv.offsetLeft) * vv.scale * zx,
    y: vm.originGlobalPt.y + (css.y - vv.offsetTop) * vv.scale * zy,
  };
}

/** Inverse of cssToGlobal (used to dispatch CDP mouse events at a mark's centre, D16). */
export function globalToCss(pt: GlobalPoint, vm: ViewportMapping): { x: number; y: number } {
  const zx = vm.pageZoom;
  const zy = vm.pageZoomY ?? vm.pageZoom;
  const vv = vm.visualViewport;
  if (zx <= 0 || zy <= 0 || vv.scale <= 0) throw new Error('globalToCss: zoom and scale must be > 0');
  return {
    x: (pt.x - vm.originGlobalPt.x) / (vv.scale * zx) + vv.offsetLeft,
    y: (pt.y - vm.originGlobalPt.y) / (vv.scale * zy) + vv.offsetTop,
  };
}

export function cssRectToGlobal(rect: GlobalRect, vm: ViewportMapping): GlobalRect {
  const p1 = cssToGlobal({ x: rect.x, y: rect.y }, vm);
  const p2 = cssToGlobal({ x: rect.x + rect.width, y: rect.y + rect.height }, vm);
  return { x: p1.x, y: p1.y, width: p2.x - p1.x, height: p2.y - p1.y };
}

export interface FormulaOriginInput {
  /** Browser window bounds in GlobalPt (CDP Browser.getWindowForTarget). */
  windowBounds: GlobalRect;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  pageZoom: number;
  /** SPEC §D.3 subtracts a bottom border; D4 omits it. Default 0 = D4 formula. */
  borderBottom?: number;
}

export interface FormulaOrigin {
  origin: GlobalPoint;
  chromeTop: number;
  border: number;
}

/**
 * Formula viewport origin (no AX, no fiducial):
 *   chromeTop = outerHeight − innerHeight × pageZoom − borderBottom
 *   border    = (outerWidth − innerWidth × pageZoom) / 2
 *   origin    = (windowBounds.x + border, windowBounds.y + chromeTop)
 */
export function computeFormulaViewportOrigin(input: FormulaOriginInput): FormulaOrigin {
  const border = (input.outerWidth - input.innerWidth * input.pageZoom) / 2;
  const chromeTop = input.outerHeight - input.innerHeight * input.pageZoom - (input.borderBottom ?? 0);
  return {
    origin: { x: input.windowBounds.x + border, y: input.windowBounds.y + chromeTop },
    chromeTop,
    border,
  };
}

/** Builds a ViewportMapping from the formula origin. Never verified (D16: originVerified:false). */
export function buildFormulaViewportMapping(
  input: FormulaOriginInput & {
    visualViewport: { offsetLeft: number; offsetTop: number; scale: number };
    computedAtMs: number;
  },
): ViewportMapping {
  const { origin } = computeFormulaViewportOrigin(input);
  return {
    originGlobalPt: origin,
    originSource: 'formula',
    pageZoom: input.pageZoom,
    visualViewport: { ...input.visualViewport },
    computedAtMs: input.computedAtMs,
    verified: false,
  };
}

// ── GlobalPt → OverlayLocal ────────────────────────────────

export function globalToOverlayLocal(pt: GlobalPoint, displayOrigin: GlobalPoint): GlobalPoint {
  return { x: pt.x - displayOrigin.x, y: pt.y - displayOrigin.y };
}

export function globalRectToOverlayLocal(rect: GlobalRect, displayOrigin: GlobalPoint): GlobalRect {
  return { x: rect.x - displayOrigin.x, y: rect.y - displayOrigin.y, width: rect.width, height: rect.height };
}

// ── Bounding-box conventions → NormBox (D13) ───────────────

/**
 * Converts a raw 4-number box from a grounder to a NormBox (Norm1000, x1 y1 x2 y2).
 * The result is NOT validated: call validateNormBox next.
 * `xyxy-abs-px` needs the image size of the frame the model saw.
 */
export function convertBbox(
  raw: readonly number[],
  convention: BboxConvention,
  imageSizePx?: { width: number; height: number },
): NormBox {
  if (raw.length !== 4) throw new Error(`convertBbox: expected 4 numbers, got ${raw.length}`);
  const [a, b, c, d] = raw as [number, number, number, number];
  if (![a, b, c, d].every(Number.isFinite)) throw new Error('convertBbox: non-finite value');
  switch (convention) {
    case 'xyxy-norm1000':
      return { x1: a, y1: b, x2: c, y2: d };
    case 'xywh-norm1000':
      return { x1: a, y1: b, x2: a + c, y2: b + d };
    case 'yxyx-norm1000':
      return { x1: b, y1: a, x2: d, y2: c };
    case 'xyxy-rel01':
      return { x1: a * NORM_MAX, y1: b * NORM_MAX, x2: c * NORM_MAX, y2: d * NORM_MAX };
    case 'xyxy-abs-px': {
      if (!imageSizePx) throw new Error('convertBbox: xyxy-abs-px needs imageSizePx');
      const p1 = imagePxToNorm({ x: a, y: b }, imageSizePx);
      const p2 = imagePxToNorm({ x: c, y: d }, imageSizePx);
      return { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
    }
    default: {
      const never: never = convention;
      throw new Error(`convertBbox: unknown convention ${String(never)}`);
    }
  }
}

export type NormBoxRejection = 'non-finite' | 'inverted' | 'zero-area' | 'too-large' | 'outside-frame';
export type NormBoxValidation = { ok: true; box: NormBox } | { ok: false; reason: NormBoxRejection };

/**
 * D3 order: reject inverted (x2 ≤ x1 or y2 ≤ y1), reject area 0, reject area > 90 % of the frame,
 * then clamp to [0, 1000] and round. A box that clamps to zero area (fully outside) is rejected too.
 */
export function validateNormBox(box: NormBox): NormBoxValidation {
  const { x1, y1, x2, y2 } = box;
  if (![x1, y1, x2, y2].every(Number.isFinite)) return { ok: false, reason: 'non-finite' };
  if (x2 <= x1 || y2 <= y1) return { ok: false, reason: 'inverted' };
  const area = (x2 - x1) * (y2 - y1);
  if (area <= 0) return { ok: false, reason: 'zero-area' };
  if (area > MAX_BOX_AREA_FRACTION * NORM_MAX * NORM_MAX) return { ok: false, reason: 'too-large' };
  const clamped: NormBox = {
    x1: Math.round(clamp(x1, 0, NORM_MAX)),
    y1: Math.round(clamp(y1, 0, NORM_MAX)),
    x2: Math.round(clamp(x2, 0, NORM_MAX)),
    y2: Math.round(clamp(y2, 0, NORM_MAX)),
  };
  if (clamped.x2 <= clamped.x1 || clamped.y2 <= clamped.y1) return { ok: false, reason: 'outside-frame' };
  return { ok: true, box: clamped };
}

/** convertBbox + validateNormBox in one call. */
export function toValidNormBox(
  raw: readonly number[],
  convention: BboxConvention,
  imageSizePx?: { width: number; height: number },
): NormBoxValidation {
  let box: NormBox;
  try {
    box = convertBbox(raw, convention, imageSizePx);
  } catch {
    return { ok: false, reason: 'non-finite' };
  }
  return validateNormBox(box);
}

// ── Display routing (SPEC §G.3) ────────────────────────────

function distanceToRect(p: GlobalPoint, r: GlobalRect): number {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.width));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.height));
  return Math.hypot(dx, dy);
}

/** Display containing the point; if none (gap between displays), the nearest one. */
export function displayForPoint(pt: GlobalPoint, displays: readonly DisplayInfo[]): DisplayInfo | undefined {
  const hit = displays.find((d) => rectContainsPoint(d.bounds, pt));
  if (hit) return hit;
  let best: DisplayInfo | undefined;
  let bestDist = Infinity;
  for (const d of displays) {
    const dist = distanceToRect(pt, d.bounds);
    if (dist < bestDist) { bestDist = dist; best = d; }
  }
  return best;
}

/** Display that owns a rect: the one containing its centre. */
export function displayForRect(rect: GlobalRect, displays: readonly DisplayInfo[]): DisplayInfo | undefined {
  return displayForPoint(rectCenter(rect), displays);
}

/** Every display the rect touches (geometry crossing an edge is drawn on each touched overlay). */
export function displaysForRect(rect: GlobalRect, displays: readonly DisplayInfo[]): DisplayInfo[] {
  const touched = displays.filter((d) => rectsIntersect(d.bounds, rect));
  if (touched.length > 0) return touched;
  const owner = displayForRect(rect, displays);
  return owner ? [owner] : [];
}

/** GlobalPt bounds of a command's geometry; null for `clear` (targetless) and labels have a point box. */
export function overlayCommandBounds(cmd: OverlayCommand): GlobalRect | null {
  switch (cmd.kind) {
    case 'circle':
    case 'spotlight':
      return cmd.rect;
    case 'highlight':
      return cmd.rects.length ? unionRects(cmd.rects) : null;
    case 'arrow':
      return boundsOfPoints([cmd.from, cmd.to]);
    case 'pointer':
      return { x: cmd.at.x, y: cmd.at.y, width: 0, height: 0 };
    case 'path':
      return cmd.points.length ? boundsOfPoints(cmd.points) : null;
    case 'label':
      return { x: cmd.anchor.x, y: cmd.anchor.y, width: 0, height: 0 };
    case 'clear':
      return null;
  }
}

/**
 * Displays that must render a command. `clear` goes to every display.
 * `padding` widens the geometry (stroke, circle padding, labels) before testing edges.
 */
export function displaysForCommand(
  cmd: OverlayCommand,
  displays: readonly DisplayInfo[],
  padding = 0,
): DisplayInfo[] {
  const b = overlayCommandBounds(cmd);
  if (!b) return [...displays];
  const padded = { x: b.x - padding, y: b.y - padding, width: b.width + 2 * padding, height: b.height + 2 * padding };
  // Zero-size geometry (pointer, label anchor) must still route to its owner display.
  if (padded.width <= 0 || padded.height <= 0) {
    const owner = displayForPoint({ x: b.x, y: b.y }, displays);
    return owner ? [owner] : [];
  }
  return displaysForRect(padded, displays);
}
