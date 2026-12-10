// Visual proofs (SPEC §L.3 #5): composite real captures (target page, transparent overlay, HUD)
// placed at their GlobalPt offsets, then cropped to a GlobalPt region. pngjs only.
import { PNG } from 'pngjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Rect } from './app';

export interface Layer {
  /** PNG bytes (any pixel density). */
  png: Buffer;
  /** GlobalPt rect the image covers. */
  rect: Rect;
  label?: string;
}

export function decode(buf: Buffer): PNG {
  return PNG.sync.read(buf);
}

/** Bilinear, premultiplied sample at fractional pixel (x, y); outside → transparent. */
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
      out[0]! += d[k]! * a * wgt;
      out[1]! += d[k + 1]! * a * wgt;
      out[2]! += d[k + 2]! * a * wgt;
      out[3]! += a * wgt;
    }
  }
}

/**
 * Renders `crop` (GlobalPt) at `scale` px per point: background colour, then each layer in order
 * with "source over". Returns the PNG.
 */
export function composite(crop: Rect, layers: Layer[], opts: { scale?: number; background?: [number, number, number] } = {}): PNG {
  const scale = opts.scale ?? 2;
  const W = Math.max(1, Math.round(crop.width * scale));
  const H = Math.max(1, Math.round(crop.height * scale));
  const out = new PNG({ width: W, height: H });
  const [br, bg, bb] = opts.background ?? [236, 236, 239];
  for (let i = 0; i < W * H; i++) {
    out.data[i * 4] = br; out.data[i * 4 + 1] = bg; out.data[i * 4 + 2] = bb; out.data[i * 4 + 3] = 255;
  }
  const px = [0, 0, 0, 0];
  for (const layer of layers) {
    const img = decode(layer.png);
    const kx = img.width / layer.rect.width;
    const ky = img.height / layer.rect.height;
    const x0 = Math.max(0, Math.floor((layer.rect.x - crop.x) * scale));
    const y0 = Math.max(0, Math.floor((layer.rect.y - crop.y) * scale));
    const x1 = Math.min(W, Math.ceil((layer.rect.x + layer.rect.width - crop.x) * scale));
    const y1 = Math.min(H, Math.ceil((layer.rect.y + layer.rect.height - crop.y) * scale));
    for (let y = y0; y < y1; y++) {
      const gy = crop.y + (y + 0.5) / scale;
      const ly = (gy - layer.rect.y) * ky;
      for (let x = x0; x < x1; x++) {
        const gx = crop.x + (x + 0.5) / scale;
        sample(img, (gx - layer.rect.x) * kx, ly, px);
        const a = px[3]!;
        if (a <= 0.002) continue;
        const k = (y * W + x) * 4;
        const d = out.data;
        // Destination is opaque: out = src (premultiplied) + dst × (1 − a).
        d[k] = Math.round(px[0]! + d[k]! * (1 - a));
        d[k + 1] = Math.round(px[1]! + d[k + 1]! * (1 - a));
        d[k + 2] = Math.round(px[2]! + d[k + 2]! * (1 - a));
        d[k + 3] = 255;
      }
    }
  }
  return out;
}

export function savePng(png: PNG, file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, PNG.sync.write(png));
  return file;
}

/** Crops a PNG that covers `rect` (GlobalPt) to `crop` (GlobalPt), at the image's own density. */
export function cropPng(buf: Buffer, rect: Rect, crop: Rect): PNG {
  const img = decode(buf);
  const kx = img.width / rect.width, ky = img.height / rect.height;
  const x0 = Math.max(0, Math.round((crop.x - rect.x) * kx));
  const y0 = Math.max(0, Math.round((crop.y - rect.y) * ky));
  const x1 = Math.min(img.width, Math.round((crop.x + crop.width - rect.x) * kx));
  const y1 = Math.min(img.height, Math.round((crop.y + crop.height - rect.y) * ky));
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) img.data.copy(out.data, y * w * 4, ((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4);
  return out;
}

/** Counts pixels close to an sRGB colour (simple RGB distance) inside `region` (GlobalPt) of an image covering `rect`. */
export function countColor(buf: Buffer | PNG, rect: Rect, region: Rect, rgb: [number, number, number], tol = 60, minAlpha = 128): number {
  const img = Buffer.isBuffer(buf) ? decode(buf) : buf;
  const kx = img.width / rect.width, ky = img.height / rect.height;
  const x0 = Math.max(0, Math.floor((region.x - rect.x) * kx));
  const y0 = Math.max(0, Math.floor((region.y - rect.y) * ky));
  const x1 = Math.min(img.width, Math.ceil((region.x + region.width - rect.x) * kx));
  const y1 = Math.min(img.height, Math.ceil((region.y + region.height - rect.y) * ky));
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const k = (y * img.width + x) * 4;
      if (img.data[k + 3]! < minAlpha) continue;
      const dr = img.data[k]! - rgb[0], dg = img.data[k + 1]! - rgb[1], db = img.data[k + 2]! - rgb[2];
      if (Math.sqrt(dr * dr + dg * dg + db * db) <= tol) n++;
    }
  }
  return n;
}

/** Fraction of pixels with alpha > 8 (transparency check for overlay captures). */
export function opaqueFraction(buf: Buffer): number {
  const img = decode(buf);
  let n = 0;
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i]! > 8) n++;
  return n / (img.width * img.height);
}

/** Bounding box (GlobalPt) of pixels near `rgb` in an image covering `rect`. */
export function colorBBox(buf: Buffer, rect: Rect, rgb: [number, number, number], tol = 60, minAlpha = 128): Rect | null {
  const img = decode(buf);
  const kx = img.width / rect.width, ky = img.height / rect.height;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const k = (y * img.width + x) * 4;
      if (img.data[k + 3]! < minAlpha) continue;
      const dr = img.data[k]! - rgb[0], dg = img.data[k + 1]! - rgb[1], db = img.data[k + 2]! - rgb[2];
      if (Math.sqrt(dr * dr + dg * dg + db * db) > tol) continue;
      if (x < x1) x1 = x; if (x > x2) x2 = x; if (y < y1) y1 = y; if (y > y2) y2 = y;
    }
  }
  if (x2 < 0) return null;
  return { x: rect.x + x1 / kx, y: rect.y + y1 / ky, width: (x2 - x1 + 1) / kx, height: (y2 - y1 + 1) / ky };
}

export const EMBER: [number, number, number] = [0xe8, 0x59, 0x0c];
