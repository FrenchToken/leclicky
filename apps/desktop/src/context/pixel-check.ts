// D5 pixel check: inside the box of every live mark, no pixel may be within ΔE 12 of an ink colour.
// ΔE is CIE76 (Euclidean distance in CIELAB, D65).
import { PNG } from 'pngjs';
import type { CoordinateFrame, GlobalRect } from '../shared/contracts';

export const INK_COLOURS = { tutor: '#E8590C', user: '#1971C2', marker: '#FFD43B' } as const;
export const INK_DELTA_E = 12;
/** Extra GlobalPt around each mark box (stroke casing, shadow). */
export const MARK_BOX_PADDING_PT = 6;

type Lab = [number, number, number];

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function rgbToLab(r: number, g: number, b: number): Lab {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const X = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
  const Y = R * 0.2126729 + G * 0.7151522 + B * 0.072175;
  const Z = (R * 0.0193339 + G * 0.119192 + B * 0.9503041) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`hexToRgb: bad colour ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function deltaE76(a: Lab, b: Lab): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

const INK_LABS: Lab[] = Object.values(INK_COLOURS).map((h) => rgbToLab(...hexToRgb(h)));

export interface PixelBox { x: number; y: number; width: number; height: number }

/** Maps GlobalPt mark boxes to ImagePx boxes of a frame (padded, clipped to the image). */
export function markBoxesToImagePx(boxes: readonly GlobalRect[], frame: CoordinateFrame, paddingPt = MARK_BOX_PADDING_PT): PixelBox[] {
  const c = frame.captureRectGlobalPt;
  if (c.width <= 0 || c.height <= 0) return [];
  const sx = frame.imageSizePx.width / c.width;
  const sy = frame.imageSizePx.height / c.height;
  const out: PixelBox[] = [];
  for (const b of boxes) {
    const x1 = Math.max(0, Math.floor((b.x - paddingPt - c.x) * sx));
    const y1 = Math.max(0, Math.floor((b.y - paddingPt - c.y) * sy));
    const x2 = Math.min(frame.imageSizePx.width, Math.ceil((b.x + b.width + paddingPt - c.x) * sx));
    const y2 = Math.min(frame.imageSizePx.height, Math.ceil((b.y + b.height + paddingPt - c.y) * sy));
    if (x2 > x1 && y2 > y1) out.push({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  }
  return out;
}

/** Counts pixels (RGBA, alpha > 0) inside the boxes within ΔE of any ink colour. Overlapping boxes count once. */
export function countInkPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  boxes: readonly PixelBox[],
  deltaE = INK_DELTA_E,
): number {
  if (boxes.length === 0) return 0;
  const seen = boxes.length > 1 ? new Uint8Array(width * height) : null;
  const cache = new Map<number, boolean>();
  let count = 0;
  for (const b of boxes) {
    const x2 = Math.min(width, b.x + b.width), y2 = Math.min(height, b.y + b.height);
    for (let y = Math.max(0, b.y); y < y2; y++) {
      for (let x = Math.max(0, b.x); x < x2; x++) {
        const p = y * width + x;
        if (seen) { if (seen[p]) continue; seen[p] = 1; }
        const o = p * 4;
        if (rgba[o + 3] === 0) continue;
        const key = (rgba[o]! << 16) | (rgba[o + 1]! << 8) | rgba[o + 2]!;
        let hit = cache.get(key);
        if (hit === undefined) {
          const lab = rgbToLab(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!);
          hit = INK_LABS.some((ink) => deltaE76(lab, ink) <= deltaE);
          cache.set(key, hit);
        }
        if (hit) count++;
      }
    }
  }
  return count;
}

export function decodePng(png: Buffer): { width: number; height: number; data: Uint8Array } {
  const img = PNG.sync.read(png);
  return { width: img.width, height: img.height, data: img.data };
}

/** Full D5 check on a PNG frame. Returns the number of ink pixels found inside live marks. */
export function inkPixelsInFrame(png: Buffer, frame: CoordinateFrame, liveMarks: readonly GlobalRect[]): number {
  if (liveMarks.length === 0) return 0;
  const img = decodePng(png);
  const scaled: CoordinateFrame = { ...frame, imageSizePx: { width: img.width, height: img.height } };
  return countInkPixels(img.data, img.width, img.height, markBoxesToImagePx(liveMarks, scaled));
}
