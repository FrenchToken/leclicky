// Annotated keyframes for the export (D15: "frame + marks composited").
// The context frame (what the model saw, marks hidden) gets the overlay capture alpha-blended on top.
// Each overlay layer is a real capturePage of one overlay window, placed by its GlobalPt rect;
// the frame covers frame.captureRectGlobalPt. Pure (pngjs only): unit-testable.
import { PNG } from 'pngjs';
import type { GlobalRect } from '../shared/contracts';

export interface OverlayLayer {
  png: Buffer;
  /** GlobalPt rect the layer image covers (the overlay window = its display bounds). */
  rectGlobalPt: GlobalRect;
}

export function decodePng(buf: Buffer): PNG {
  return PNG.sync.read(buf);
}

export function encodePng(png: PNG): Buffer {
  return PNG.sync.write(png);
}

/** PNG width/height from the IHDR chunk, without decoding. */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Bilinear RGBA sample at fractional pixel (x, y); outside the image → transparent. */
function sample(img: PNG, x: number, y: number, out: number[]): void {
  const w = img.width, h = img.height, d = img.data;
  const x0 = Math.floor(x - 0.5), y0 = Math.floor(y - 0.5);
  const fx = x - 0.5 - x0, fy = y - 0.5 - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const px = x0 + i, py = y0 + j;
      const wgt = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
      if (wgt === 0 || px < 0 || py < 0 || px >= w || py >= h) continue;
      const k = (py * w + px) * 4;
      const a = d[k + 3]! / 255;
      // Premultiplied accumulation avoids dark fringes at stroke edges.
      out[0]! += d[k]! * a * wgt;
      out[1]! += d[k + 1]! * a * wgt;
      out[2]! += d[k + 2]! * a * wgt;
      out[3]! += a * wgt;
    }
  }
}

/**
 * Composites overlay layers onto a base frame. The base image covers `baseRectGlobalPt`; each base
 * pixel centre is mapped to GlobalPt, then into each layer's pixels (any scale factor), sampled
 * bilinearly and blended with "source over". Returns a new PNG buffer (same size as the base).
 */
export function compositeLayers(basePng: Buffer, baseRectGlobalPt: GlobalRect, layers: OverlayLayer[]): Buffer {
  const base = decodePng(basePng);
  const out = new PNG({ width: base.width, height: base.height });
  base.data.copy(out.data);
  const decoded = layers.map((l) => ({ img: decodePng(l.png), rect: l.rectGlobalPt }));
  const px: number[] = [0, 0, 0, 0];
  const sx = baseRectGlobalPt.width / base.width;
  const sy = baseRectGlobalPt.height / base.height;
  for (const { img, rect } of decoded) {
    const kx = img.width / rect.width;
    const ky = img.height / rect.height;
    // Only the base pixels inside the layer rect.
    const bx0 = Math.max(0, Math.floor((rect.x - baseRectGlobalPt.x) / sx));
    const by0 = Math.max(0, Math.floor((rect.y - baseRectGlobalPt.y) / sy));
    const bx1 = Math.min(base.width, Math.ceil((rect.x + rect.width - baseRectGlobalPt.x) / sx));
    const by1 = Math.min(base.height, Math.ceil((rect.y + rect.height - baseRectGlobalPt.y) / sy));
    for (let by = by0; by < by1; by++) {
      const gy = baseRectGlobalPt.y + (by + 0.5) * sy;
      const ly = (gy - rect.y) * ky;
      for (let bx = bx0; bx < bx1; bx++) {
        const gx = baseRectGlobalPt.x + (bx + 0.5) * sx;
        const lx = (gx - rect.x) * kx;
        sample(img, lx, ly, px);
        const a = px[3]!;
        if (a <= 0.002) continue;
        const k = (by * base.width + bx) * 4;
        const d = out.data;
        const da = d[k + 3]! / 255;
        const oa = a + da * (1 - a);
        // px holds premultiplied colour.
        d[k] = Math.round((px[0]! + d[k]! * da * (1 - a)) / oa);
        d[k + 1] = Math.round((px[1]! + d[k + 1]! * da * (1 - a)) / oa);
        d[k + 2] = Math.round((px[2]! + d[k + 2]! * da * (1 - a)) / oa);
        d[k + 3] = Math.round(oa * 255);
      }
    }
  }
  return encodePng(out);
}

/** Crops a layer to a GlobalPt rect and returns it at the layer's own pixel scale (no base frame). */
export function cropLayer(layer: OverlayLayer, cropGlobalPt: GlobalRect): Buffer {
  const img = decodePng(layer.png);
  const kx = img.width / layer.rectGlobalPt.width;
  const ky = img.height / layer.rectGlobalPt.height;
  const x0 = Math.max(0, Math.round((cropGlobalPt.x - layer.rectGlobalPt.x) * kx));
  const y0 = Math.max(0, Math.round((cropGlobalPt.y - layer.rectGlobalPt.y) * ky));
  const x1 = Math.min(img.width, Math.round((cropGlobalPt.x + cropGlobalPt.width - layer.rectGlobalPt.x) * kx));
  const y1 = Math.min(img.height, Math.round((cropGlobalPt.y + cropGlobalPt.height - layer.rectGlobalPt.y) * ky));
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    const sy = y0 + y;
    if (sy >= img.height) break;
    img.data.copy(out.data, y * w * 4, (sy * img.width + x0) * 4, (sy * img.width + x0 + Math.min(w, img.width - x0)) * 4);
  }
  return encodePng(out);
}
