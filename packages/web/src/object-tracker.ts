import type { ViewportRect } from './dom-snapshot.js';

export const DEFAULT_TRACK_WIDTH = 160;
export const DEFAULT_TRACK_HEIGHT = 120;
export const DEFAULT_PATCH_SIZE = 16;

const COARSE_SIZE = 8;
const MIN_CHANNEL_STD = 3.0;
const MIN_NORM_SIZE = 0.025;
const MAX_NORM_SIZE = 0.96;

export interface TrackingFrame {
  readonly width: number;
  readonly height: number;
  /** BT.601 luma plane (0..255), length = width * height. */
  readonly luma: Uint8Array;
  /** Optional Cb chroma plane (0..255, neutral 128), length = width * height. */
  readonly chromaU?: Uint8Array;
  /** Optional Cr chroma plane (0..255, neutral 128), length = width * height. */
  readonly chromaV?: Uint8Array;
}

export interface TrackTargetInput {
  /** Original mark index (or caller slot index). */
  markIndex: number;
  /** Normalized 0..1 bounding rectangle on the anchor frame. */
  roi: ViewportRect;
  /** Optional caller identifier. */
  id?: string;
}

export interface ObjectTrackerOptions {
  /** Patch width/height in samples (default 16 -> 16x16 descriptor). */
  patchSize?: number;
  /** Three scale multipliers evaluated per tick (default [0.93, 1.0, 1.07]). */
  scaleFactors?: readonly [number, number, number];
  /** Normalized search radius relative to frame size around predicted center (default 0.18). */
  searchRadius?: number;
  /** Coarse search step in working-frame pixels (default 3). */
  coarseStride?: number;
  /** Base EMA smoothing factor for center position (0..1, default 0.58). */
  positionSmoothing?: number;
  /** EMA smoothing factor for width/height scale updates (0..1, default 0.45). */
  scaleSmoothing?: number;
  /** Minimum combined ZNCC score to treat a match as valid (default 0.52). */
  minConfidence?: number;
  /** Consecutive low-confidence frames before transitioning to lost (default 4). */
  lostAfterFrames?: number;
  /** Minimum confidence required to cautiously refresh the template (default 0.88). */
  templateUpdateMinConfidence?: number;
  /** Template EMA blend rate during cautious refresh (default 0.08). */
  templateUpdateRate?: number;
  /** Minimum frames between cautious template refreshes (default 5). */
  templateUpdateInterval?: number;
  /** Minimum cumulative scale relative to initial ROI (default 0.45). */
  minScale?: number;
  /** Maximum cumulative scale relative to initial ROI (default 2.4). */
  maxScale?: number;
  /** Allow a lost track to recover when re-acquired at high confidence (default true). */
  allowRecovery?: boolean;
  /** Minimum confidence required to recover a lost track (default 0.72). */
  recoveryConfidence?: number;
}

export interface TrackedObjectState {
  readonly markIndex: number;
  readonly id?: string;
  /** Initial normalized ROI captured from the anchor frame. */
  readonly initialRoi: ViewportRect;
  /** Current tracked normalized ROI (smoothed x, y, width, height). */
  readonly roi: ViewportRect;
  /** Cumulative scale relative to initialRoi (1.0 at initialization). */
  readonly scale: number;
  /** Match confidence in [0, 1] on the most recent update. */
  readonly confidence: number;
  /** True when the object is currently considered lost/occluded. */
  readonly lost: boolean;
  /** True only on the tick where the object transitioned from active to lost. */
  readonly justLost: boolean;
  /** Consecutive low-confidence frame count. */
  readonly lowConfidenceFrames: number;
}

interface PatchDescriptor {
  readonly size: number;
  readonly yRaw: Float32Array;
  readonly uRaw: Float32Array;
  readonly vRaw: Float32Array;
  readonly yNorm: Float32Array;
  readonly uNorm: Float32Array;
  readonly vNorm: Float32Array;
  yMean: number;
  uMean: number;
  vMean: number;
  yStd: number;
  uStd: number;
  vStd: number;
  hasChroma: boolean;
  readonly coarseYNorm: Float32Array;
  readonly coarseUNorm: Float32Array;
  readonly coarseVNorm: Float32Array;
  coarseYStd: number;
  coarseUStd: number;
  coarseVStd: number;
}

interface InternalTrack {
  readonly markIndex: number;
  readonly id?: string;
  readonly initialRoi: ViewportRect;
  cx: number;
  cy: number;
  width: number;
  height: number;
  vx: number;
  vy: number;
  scale: number;
  confidence: number;
  lost: boolean;
  justLost: boolean;
  lowConfidenceFrames: number;
  framesSinceRefresh: number;
  readonly captureMargin: number;
  readonly initialTemplate: PatchDescriptor;
  readonly template: PatchDescriptor;
}

const clampUnit = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampRange = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Convert an RGBA pixel buffer into a compact BT.601 luma + Cb/Cr TrackingFrame. */
export function rgbaToTrackingFrame(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
): TrackingFrame {
  const count = width * height;
  const luma = new Uint8Array(count);
  const chromaU = new Uint8Array(count);
  const chromaV = new Uint8Array(count);
  for (let i = 0, k = 0; i < count; i++, k += 4) {
    const r = rgba[k]!;
    const g = rgba[k + 1]!;
    const b = rgba[k + 2]!;
    luma[i] = (77 * r + 150 * g + 29 * b + 128) >> 8;
    chromaU[i] = ((-43 * r - 84 * g + 127 * b) >> 8) + 128;
    chromaV[i] = ((127 * r - 106 * g - 21 * b) >> 8) + 128;
  }
  return { width, height, luma, chromaU, chromaV };
}

/** Box-downsample a luma plane into a smaller grid (e.g. 160x120 -> 24x16 scene signature). */
export function downsampleLuma(
  luma: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const out = new Uint8Array(dstW * dstH);
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = Math.floor((dy * srcH) / dstH);
    const y1 = Math.max(y0 + 1, Math.floor(((dy + 1) * srcH) / dstH));
    for (let dx = 0; dx < dstW; dx++) {
      const x0 = Math.floor((dx * srcW) / dstW);
      const x1 = Math.max(x0 + 1, Math.floor(((dx + 1) * srcW) / dstW));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * srcW;
        for (let x = x0; x < x1; x++) {
          sum += luma[row + x]!;
          count++;
        }
      }
      out[dy * dstW + dx] = count ? Math.round(sum / count) : 0;
    }
  }
  return out;
}

/** Capture a TrackingFrame from a video or canvas element onto a reusable working canvas. */
export function readTrackingFrame(
  canvas: HTMLCanvasElement,
  source: HTMLVideoElement | HTMLCanvasElement,
): TrackingFrame | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    const { width, height } = canvas;
    ctx.drawImage(source, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    return rgbaToTrackingFrame(data, width, height);
  } catch {
    return null;
  }
}

function sampleBilinear(plane: Uint8Array, w: number, h: number, x: number, y: number): number {
  const cx = x < 0 ? 0 : x > w - 1 ? w - 1 : x;
  const cy = y < 0 ? 0 : y > h - 1 ? h - 1 : y;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const fx = cx - x0;
  const fy = cy - y0;
  const r0 = y0 * w;
  const r1 = y1 * w;
  const v00 = plane[r0 + x0]!;
  const v10 = plane[r0 + x1]!;
  const v01 = plane[r1 + x0]!;
  const v11 = plane[r1 + x1]!;
  return (v00 + (v10 - v00) * fx) * (1 - fy) + (v01 + (v11 - v01) * fx) * fy;
}

function normalizeInto(raw: Float32Array, out: Float32Array): { mean: number; std: number } {
  const n = raw.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += raw[i]!;
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = raw[i]! - mean;
    out[i] = d;
    sq += d * d;
  }
  const norm = Math.sqrt(sq);
  const std = Math.sqrt(sq / n);
  if (norm > 1e-6) {
    const inv = 1 / norm;
    for (let i = 0; i < n; i++) out[i] = out[i]! * inv;
  } else {
    out.fill(0);
  }
  return { mean, std };
}

function rebuildCoarseChannel(raw: Float32Array, size: number, outNorm: Float32Array, scratch: Float32Array): number {
  const step = size / COARSE_SIZE;
  if (step === 2) {
    for (let v = 0; v < COARSE_SIZE; v++) {
      const r0 = v * 2 * size;
      const r1 = (v * 2 + 1) * size;
      const dstRow = v * COARSE_SIZE;
      for (let u = 0; u < COARSE_SIZE; u++) {
        const c0 = u * 2;
        scratch[dstRow + u] = (raw[r0 + c0]! + raw[r0 + c0 + 1]! + raw[r1 + c0]! + raw[r1 + c0 + 1]!) * 0.25;
      }
    }
  } else {
    for (let v = 0; v < COARSE_SIZE; v++) {
      const sy = Math.min(size - 1, Math.floor((v + 0.5) * step));
      const dstRow = v * COARSE_SIZE;
      const srcRow = sy * size;
      for (let u = 0; u < COARSE_SIZE; u++) {
        const sx = Math.min(size - 1, Math.floor((u + 0.5) * step));
        scratch[dstRow + u] = raw[srcRow + sx]!;
      }
    }
  }
  return normalizeInto(scratch, outNorm).std;
}

function finalizeDescriptor(desc: PatchDescriptor, coarseScratch: Float32Array): void {
  const yStats = normalizeInto(desc.yRaw, desc.yNorm);
  desc.yMean = yStats.mean;
  desc.yStd = yStats.std;
  desc.coarseYStd = rebuildCoarseChannel(desc.yRaw, desc.size, desc.coarseYNorm, coarseScratch);

  if (desc.hasChroma) {
    const uStats = normalizeInto(desc.uRaw, desc.uNorm);
    const vStats = normalizeInto(desc.vRaw, desc.vNorm);
    desc.uMean = uStats.mean;
    desc.uStd = uStats.std;
    desc.vMean = vStats.mean;
    desc.vStd = vStats.std;
    desc.coarseUStd = rebuildCoarseChannel(desc.uRaw, desc.size, desc.coarseUNorm, coarseScratch);
    desc.coarseVStd = rebuildCoarseChannel(desc.vRaw, desc.size, desc.coarseVNorm, coarseScratch);
  } else {
    desc.uMean = 128;
    desc.vMean = 128;
    desc.uStd = 0;
    desc.vStd = 0;
    desc.coarseUStd = 0;
    desc.coarseVStd = 0;
    desc.uNorm.fill(0);
    desc.vNorm.fill(0);
    desc.coarseUNorm.fill(0);
    desc.coarseVNorm.fill(0);
  }
}

function cloneDescriptor(src: PatchDescriptor): PatchDescriptor {
  return {
    size: src.size,
    yRaw: new Float32Array(src.yRaw),
    uRaw: new Float32Array(src.uRaw),
    vRaw: new Float32Array(src.vRaw),
    yNorm: new Float32Array(src.yNorm),
    uNorm: new Float32Array(src.uNorm),
    vNorm: new Float32Array(src.vNorm),
    yMean: src.yMean,
    uMean: src.uMean,
    vMean: src.vMean,
    yStd: src.yStd,
    uStd: src.uStd,
    vStd: src.vStd,
    hasChroma: src.hasChroma,
    coarseYNorm: new Float32Array(src.coarseYNorm),
    coarseUNorm: new Float32Array(src.coarseUNorm),
    coarseVNorm: new Float32Array(src.coarseVNorm),
    coarseYStd: src.coarseYStd,
    coarseUStd: src.coarseUStd,
    coarseVStd: src.coarseVStd,
  };
}

function extractPatchInto(
  frame: TrackingFrame,
  cxPx: number,
  cyPx: number,
  pwPx: number,
  phPx: number,
  size: number,
  yOut: Float32Array,
  uOut: Float32Array,
  vOut: Float32Array,
): boolean {
  const { width, height, luma, chromaU, chromaV } = frame;
  const hasChroma = Boolean(chromaU && chromaV);
  const invSize = 1 / size;
  let idx = 0;
  for (let v = 0; v < size; v++) {
    const sy = cyPx + ((v + 0.5) * invSize - 0.5) * phPx;
    for (let u = 0; u < size; u++) {
      const sx = cxPx + ((u + 0.5) * invSize - 0.5) * pwPx;
      yOut[idx] = sampleBilinear(luma, width, height, sx, sy);
      if (hasChroma) {
        uOut[idx] = sampleBilinear(chromaU!, width, height, sx, sy);
        vOut[idx] = sampleBilinear(chromaV!, width, height, sx, sy);
      }
      idx++;
    }
  }
  return hasChroma;
}

function createDescriptor(
  frame: TrackingFrame,
  cxPx: number,
  cyPx: number,
  pwPx: number,
  phPx: number,
  size: number,
  coarseScratch: Float32Array,
): PatchDescriptor {
  const n = size * size;
  const coarseN = COARSE_SIZE * COARSE_SIZE;
  const yRaw = new Float32Array(n);
  const uRaw = new Float32Array(n);
  const vRaw = new Float32Array(n);
  const hasChroma = extractPatchInto(frame, cxPx, cyPx, pwPx, phPx, size, yRaw, uRaw, vRaw);
  const desc: PatchDescriptor = {
    size,
    yRaw,
    uRaw,
    vRaw,
    yNorm: new Float32Array(n),
    uNorm: new Float32Array(n),
    vNorm: new Float32Array(n),
    yMean: 0,
    uMean: 128,
    vMean: 128,
    yStd: 0,
    uStd: 0,
    vStd: 0,
    hasChroma,
    coarseYNorm: new Float32Array(coarseN),
    coarseUNorm: new Float32Array(coarseN),
    coarseVNorm: new Float32Array(coarseN),
    coarseYStd: 0,
    coarseUStd: 0,
    coarseVStd: 0,
  };
  finalizeDescriptor(desc, coarseScratch);
  return desc;
}

function scorePlaneCoarse(
  plane: Uint8Array,
  w: number,
  h: number,
  candX: number,
  candY: number,
  ox: Int16Array,
  oy: Int16Array,
  tNorm: Float32Array,
  tStd: number,
  interior: boolean,
): number {
  let sum = 0;
  let sum2 = 0;
  let dot = 0;
  if (interior) {
    for (let v = 0; v < COARSE_SIZE; v++) {
      const rowOffset = (candY + oy[v]!) * w + candX;
      const tRow = v * COARSE_SIZE;
      for (let u = 0; u < COARSE_SIZE; u++) {
        const val = plane[rowOffset + ox[u]!]!;
        sum += val;
        sum2 += val * val;
        dot += tNorm[tRow + u]! * val;
      }
    }
  } else {
    for (let v = 0; v < COARSE_SIZE; v++) {
      const py = candY + oy[v]!;
      const cy = py < 0 ? 0 : py >= h ? h - 1 : py;
      const rowOffset = cy * w;
      const tRow = v * COARSE_SIZE;
      for (let u = 0; u < COARSE_SIZE; u++) {
        const px = candX + ox[u]!;
        const cx = px < 0 ? 0 : px >= w ? w - 1 : px;
        const val = plane[rowOffset + cx]!;
        sum += val;
        sum2 += val * val;
        dot += tNorm[tRow + u]! * val;
      }
    }
  }
  const n = COARSE_SIZE * COARSE_SIZE;
  const variance = sum2 - (sum * sum) / n;
  if (variance <= 1e-6) return 0;
  const std = Math.sqrt(variance / n);
  if (std < 1.0) return 0;
  let ncc = dot / Math.sqrt(variance);
  const minStd = Math.max(2.5, tStd * 0.18);
  if (std < minStd) ncc *= std / minStd;
  return ncc;
}

function visibleFraction(cx: number, cy: number, sw: number, sh: number, w: number, h: number): number {
  const halfW = sw * 0.5;
  const halfH = sh * 0.5;
  const x0 = Math.max(0, cx - halfW);
  const y0 = Math.max(0, cy - halfH);
  const x1 = Math.min(w, cx + halfW);
  const y1 = Math.min(h, cy + halfH);
  const visW = Math.max(0, x1 - x0);
  const visH = Math.max(0, y1 - y0);
  const area = sw * sh;
  return area > 1e-6 ? (visW * visH) / area : 0;
}

function scoreCoarseCandidate(
  frame: TrackingFrame,
  desc: PatchDescriptor,
  candX: number,
  candY: number,
  ox: Int16Array,
  oy: Int16Array,
  useChroma: boolean,
): number {
  const { width, height, luma, chromaU, chromaV } = frame;
  const interior =
    candX + ox[0]! >= 0 &&
    candX + ox[COARSE_SIZE - 1]! < width &&
    candY + oy[0]! >= 0 &&
    candY + oy[COARSE_SIZE - 1]! < height;

  const useY = desc.coarseYStd >= MIN_CHANNEL_STD;
  const useU = useChroma && desc.hasChroma && Boolean(chromaU) && desc.coarseUStd >= MIN_CHANNEL_STD;
  const useV = useChroma && desc.hasChroma && Boolean(chromaV) && desc.coarseVStd >= MIN_CHANNEL_STD;

  let weightSum = 0;
  let scoreSum = 0;
  if (useY) {
    const wY = useU || useV ? 0.70 : 1.0;
    scoreSum += wY * scorePlaneCoarse(luma, width, height, candX, candY, ox, oy, desc.coarseYNorm, desc.coarseYStd, interior);
    weightSum += wY;
  }
  if (useU) {
    const wU = useY ? 0.15 : 0.5;
    scoreSum += wU * scorePlaneCoarse(chromaU!, width, height, candX, candY, ox, oy, desc.coarseUNorm, desc.coarseUStd, interior);
    weightSum += wU;
  }
  if (useV) {
    const wV = useY ? 0.15 : 0.5;
    scoreSum += wV * scorePlaneCoarse(chromaV!, width, height, candX, candY, ox, oy, desc.coarseVNorm, desc.coarseVStd, interior);
    weightSum += wV;
  }
  if (weightSum <= 0) {
    // Fallback for flat patches: compare mean luma/chroma distance
    const px = clampRange(candX, 0, width - 1);
    const py = clampRange(candY, 0, height - 1);
    const idx = py * width + px;
    const dy = Math.abs(luma[idx]! - desc.yMean);
    const du = chromaU ? Math.abs(chromaU[idx]! - desc.uMean) : 0;
    const dv = chromaV ? Math.abs(chromaV[idx]! - desc.vMean) : 0;
    return Math.max(0, 1 - (dy + du + dv) / 180);
  }
  return scoreSum / weightSum;
}

function scorePlaneFine(
  plane: Uint8Array,
  w: number,
  h: number,
  xCoords: Float32Array,
  yCoords: Float32Array,
  size: number,
  tNorm: Float32Array,
  tStd: number,
): { ncc: number; mean: number } {
  let sum = 0;
  let sum2 = 0;
  let dot = 0;
  const maxX = w - 1;
  const maxY = h - 1;
  let idx = 0;
  for (let v = 0; v < size; v++) {
    const fyRaw = yCoords[v]!;
    const cy = fyRaw < 0 ? 0 : fyRaw > maxY ? maxY : fyRaw;
    const y0 = cy | 0;
    const y1 = y0 + 1 < h ? y0 + 1 : y0;
    const fy = cy - y0;
    const iy = 1 - fy;
    const r0 = y0 * w;
    const r1 = y1 * w;
    for (let u = 0; u < size; u++) {
      const fxRaw = xCoords[u]!;
      const cx = fxRaw < 0 ? 0 : fxRaw > maxX ? maxX : fxRaw;
      const x0 = cx | 0;
      const x1 = x0 + 1 < w ? x0 + 1 : x0;
      const fx = cx - x0;
      const v00 = plane[r0 + x0]!;
      const v10 = plane[r0 + x1]!;
      const v01 = plane[r1 + x0]!;
      const v11 = plane[r1 + x1]!;
      const val = (v00 + (v10 - v00) * fx) * iy + (v01 + (v11 - v01) * fx) * fy;
      sum += val;
      sum2 += val * val;
      dot += tNorm[idx]! * val;
      idx++;
    }
  }
  const n = size * size;
  const mean = sum / n;
  const variance = sum2 - (sum * sum) / n;
  if (variance <= 1e-6) return { ncc: 0, mean };
  const std = Math.sqrt(variance / n);
  if (std < 1.0) return { ncc: 0, mean };
  let ncc = dot / Math.sqrt(variance);
  const minStd = Math.max(2.5, tStd * 0.18);
  if (std < minStd) ncc *= std / minStd;
  return { ncc, mean };
}

function scoreFineCandidate(
  frame: TrackingFrame,
  desc: PatchDescriptor,
  cxPx: number,
  cyPx: number,
  swPx: number,
  shPx: number,
  xCoords: Float32Array,
  yCoords: Float32Array,
): number {
  const { width, height, luma, chromaU, chromaV } = frame;
  if (visibleFraction(cxPx, cyPx, swPx, shPx, width, height) < 0.45) return -1;

  const size = desc.size;
  const invSize = 1 / size;
  for (let i = 0; i < size; i++) {
    const t = (i + 0.5) * invSize - 0.5;
    xCoords[i] = cxPx + t * swPx;
    yCoords[i] = cyPx + t * shPx;
  }

  const useY = desc.yStd >= MIN_CHANNEL_STD;
  const hasFrameChroma = desc.hasChroma && Boolean(chromaU && chromaV);
  const useU = hasFrameChroma && desc.uStd >= MIN_CHANNEL_STD;
  const useV = hasFrameChroma && desc.vStd >= MIN_CHANNEL_STD;

  let weightSum = 0;
  let scoreSum = 0;
  let uMean = desc.uMean;
  let vMean = desc.vMean;
  let measuredChromaMean = false;

  if (useY) {
    const wY = useU || useV ? 0.70 : 1.0;
    const resY = scorePlaneFine(luma, width, height, xCoords, yCoords, size, desc.yNorm, desc.yStd);
    scoreSum += wY * resY.ncc;
    weightSum += wY;
  }
  if (useU) {
    const wU = useY ? 0.15 : 0.5;
    const resU = scorePlaneFine(chromaU!, width, height, xCoords, yCoords, size, desc.uNorm, desc.uStd);
    scoreSum += wU * resU.ncc;
    weightSum += wU;
    uMean = resU.mean;
    measuredChromaMean = true;
  }
  if (useV) {
    const wV = useY ? 0.15 : 0.5;
    const resV = scorePlaneFine(chromaV!, width, height, xCoords, yCoords, size, desc.vNorm, desc.vStd);
    scoreSum += wV * resV.ncc;
    weightSum += wV;
    vMean = resV.mean;
    measuredChromaMean = true;
  }

  if (weightSum <= 0) {
    const resY = scorePlaneFine(luma, width, height, xCoords, yCoords, size, desc.yNorm, desc.yStd);
    const dy = Math.abs(resY.mean - desc.yMean);
    return Math.max(0, 1 - dy / 140);
  }

  let score = scoreSum / weightSum;

  // Mild chroma-mean guard: auto-exposure leaves Cb/Cr nearly unchanged, while swapping
  // to a differently colored object or neutral occluder shifts Cb/Cr noticeably.
  if (hasFrameChroma) {
    if (!measuredChromaMean) {
      // Sample 4 interior taps to estimate chroma mean cheaply when chroma std was low.
      let su = 0;
      let sv = 0;
      const taps = [Math.floor(size * 0.25), Math.floor(size * 0.75)];
      for (const ty of taps) {
        const py = clampRange(Math.round(yCoords[ty]!), 0, height - 1);
        const row = py * width;
        for (const tx of taps) {
          const px = clampRange(Math.round(xCoords[tx]!), 0, width - 1);
          su += chromaU![row + px]!;
          sv += chromaV![row + px]!;
        }
      }
      uMean = su * 0.25;
      vMean = sv * 0.25;
    }
    const chromaDist = Math.abs(uMean - desc.uMean) + Math.abs(vMean - desc.vMean);
    if (chromaDist > 28) {
      const chromaFactor = Math.max(0.25, 1 - (chromaDist - 28) / 90);
      score *= chromaFactor;
    }
  }

  return score;
}

function fitParabolicScale(
  s0: number,
  s1: number,
  s2: number,
  v0: number,
  v1: number,
  v2: number,
): number {
  if (v2 > v1 && v2 >= v0) return s2;
  if (v0 > v1 && v0 > v2) return s0;
  // v1 is the peak: fit quadratic through (s0, v0), (s1, v1), (s2, v2)
  const denom = (s0 - s1) * (s0 - s2) * (s1 - s2);
  if (Math.abs(denom) < 1e-9) return s1;
  const a = (s2 * (v1 - v0) + s1 * (v0 - v2) + s0 * (v2 - v1)) / denom;
  const b = (s2 * s2 * (v0 - v1) + s1 * s1 * (v2 - v0) + s0 * s0 * (v1 - v2)) / denom;
  if (a >= -1e-6) return s1;
  return clampRange(-b / (2 * a), s0, s2);
}

function fitParabolicOffset(left: number, center: number, right: number): number {
  const denom = left - 2 * center + right;
  if (denom >= -1e-6) return 0;
  return clampRange((0.5 * (left - right)) / denom, -0.5, 0.5);
}

function buildRoiFromCenter(cx: number, cy: number, width: number, height: number): ViewportRect {
  const w = clampRange(width, MIN_NORM_SIZE, MAX_NORM_SIZE);
  const h = clampRange(height, MIN_NORM_SIZE, MAX_NORM_SIZE);
  const x = clampRange(cx - w * 0.5, 0, Math.max(0, 1 - w));
  const y = clampRange(cy - h * 0.5, 0, Math.max(0, 1 - h));
  return { x, y, width: w, height: h };
}

function toPublicState(track: InternalTrack): TrackedObjectState {
  return {
    markIndex: track.markIndex,
    ...(track.id !== undefined ? { id: track.id } : {}),
    initialRoi: { ...track.initialRoi },
    roi: buildRoiFromCenter(track.cx, track.cy, track.width, track.height),
    scale: track.scale,
    confidence: track.confidence,
    lost: track.lost,
    justLost: track.justLost,
    lowConfidenceFrames: track.lowConfidenceFrames,
  };
}

/**
 * Fast, dependency-free multi-object 2D translation + scale tracker operating on a
 * compact luma+chroma working frame (e.g. 160x120) at 30 fps (< 3 ms for 6 objects).
 */
export class MultiObjectTracker {
  private readonly patchSize: number;
  private readonly scaleFactors: readonly [number, number, number];
  private readonly searchRadius: number;
  private readonly coarseStride: number;
  private readonly positionSmoothing: number;
  private readonly scaleSmoothing: number;
  private readonly minConfidence: number;
  private readonly lostAfterFrames: number;
  private readonly templateUpdateMinConfidence: number;
  private readonly templateUpdateRate: number;
  private readonly templateUpdateInterval: number;
  private readonly minScale: number;
  private readonly maxScale: number;
  private readonly allowRecovery: boolean;
  private readonly recoveryConfidence: number;

  private tracks: InternalTrack[] = [];
  private readonly byMarkIndex = new Map<number, InternalTrack>();

  // Reusable scratch buffers (zero per-frame heap allocations in hot path)
  private readonly coarseScratch = new Float32Array(COARSE_SIZE * COARSE_SIZE);
  private readonly xCoords: Float32Array;
  private readonly yCoords: Float32Array;
  private readonly refreshY: Float32Array;
  private readonly refreshU: Float32Array;
  private readonly refreshV: Float32Array;
  private readonly coarseOffsetsX: [Int16Array, Int16Array, Int16Array] = [
    new Int16Array(COARSE_SIZE),
    new Int16Array(COARSE_SIZE),
    new Int16Array(COARSE_SIZE),
  ];
  private readonly coarseOffsetsY: [Int16Array, Int16Array, Int16Array] = [
    new Int16Array(COARSE_SIZE),
    new Int16Array(COARSE_SIZE),
    new Int16Array(COARSE_SIZE),
  ];

  constructor(options: ObjectTrackerOptions = {}) {
    this.patchSize = Math.max(8, Math.round(options.patchSize ?? DEFAULT_PATCH_SIZE));
    this.scaleFactors = options.scaleFactors ?? [0.93, 1.0, 1.07];
    this.searchRadius = clampRange(options.searchRadius ?? 0.18, 0.05, 0.45);
    this.coarseStride = Math.max(1, Math.round(options.coarseStride ?? 3));
    this.positionSmoothing = clampRange(options.positionSmoothing ?? 0.58, 0.1, 1.0);
    this.scaleSmoothing = clampRange(options.scaleSmoothing ?? 0.45, 0.05, 1.0);
    this.minConfidence = clampRange(options.minConfidence ?? 0.52, 0.1, 0.95);
    this.lostAfterFrames = Math.max(1, Math.round(options.lostAfterFrames ?? 4));
    this.templateUpdateMinConfidence = clampRange(options.templateUpdateMinConfidence ?? 0.88, 0.6, 0.99);
    this.templateUpdateRate = clampRange(options.templateUpdateRate ?? 0.08, 0.01, 0.35);
    this.templateUpdateInterval = Math.max(1, Math.round(options.templateUpdateInterval ?? 5));
    this.minScale = clampRange(options.minScale ?? 0.45, 0.2, 0.95);
    this.maxScale = clampRange(options.maxScale ?? 2.4, 1.1, 5.0);
    this.allowRecovery = options.allowRecovery ?? true;
    this.recoveryConfidence = clampRange(options.recoveryConfidence ?? 0.72, this.minConfidence, 0.98);

    const n = this.patchSize * this.patchSize;
    this.xCoords = new Float32Array(this.patchSize);
    this.yCoords = new Float32Array(this.patchSize);
    this.refreshY = new Float32Array(n);
    this.refreshU = new Float32Array(n);
    this.refreshV = new Float32Array(n);
  }

  get count(): number {
    return this.tracks.length;
  }

  clear(): void {
    this.tracks = [];
    this.byMarkIndex.clear();
  }

  /** Capture independent per-object patch descriptors from the anchor frame. */
  init(anchorFrame: TrackingFrame, targets: readonly TrackTargetInput[]): readonly TrackedObjectState[] {
    this.clear();
    const { width: frameW, height: frameH } = anchorFrame;
    if (!frameW || !frameH) return [];

    for (const target of targets) {
      const w = clampRange(target.roi.width, MIN_NORM_SIZE, MAX_NORM_SIZE);
      const h = clampRange(target.roi.height, MIN_NORM_SIZE, MAX_NORM_SIZE);
      const x = clampRange(target.roi.x, 0, Math.max(0, 1 - w));
      const y = clampRange(target.roi.y, 0, Math.max(0, 1 - h));
      const initialRoi: ViewportRect = { x, y, width: w, height: h };
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const cxPx = cx * frameW;
      const cyPx = cy * frameH;
      const pwPx = Math.max(4, w * frameW);
      const phPx = Math.max(4, h * frameH);

      let captureMargin = 1.0;
      let template = createDescriptor(anchorFrame, cxPx, cyPx, pwPx, phPx, this.patchSize, this.coarseScratch);
      // If the interior ROI is nearly flat, expand capture margin slightly to lock onto box edges.
      if (template.yStd < MIN_CHANNEL_STD && template.uStd < MIN_CHANNEL_STD && template.vStd < MIN_CHANNEL_STD) {
        captureMargin = 1.28;
        template = createDescriptor(
          anchorFrame,
          cxPx,
          cyPx,
          pwPx * captureMargin,
          phPx * captureMargin,
          this.patchSize,
          this.coarseScratch,
        );
      }

      const track: InternalTrack = {
        markIndex: target.markIndex,
        id: target.id,
        initialRoi,
        cx,
        cy,
        width: w,
        height: h,
        vx: 0,
        vy: 0,
        scale: 1.0,
        confidence: 1.0,
        lost: false,
        justLost: false,
        lowConfidenceFrames: 0,
        framesSinceRefresh: 0,
        captureMargin,
        initialTemplate: cloneDescriptor(template),
        template,
      };
      this.tracks.push(track);
      this.byMarkIndex.set(target.markIndex, track);
    }

    return this.getStates();
  }

  /** Advance all tracked objects independently on a new live frame. */
  update(
    liveFrame: TrackingFrame,
    globalShiftHint?: { dx: number; dy: number },
  ): readonly TrackedObjectState[] {
    if (!this.tracks.length || !liveFrame.width || !liveFrame.height) return [];

    for (let i = 0; i < this.tracks.length; i++) {
      this.updateTrack(this.tracks[i]!, liveFrame, globalShiftHint);
    }

    return this.getStates();
  }

  getStates(): readonly TrackedObjectState[] {
    return this.tracks.map(toPublicState);
  }

  getByMarkIndex(markIndex: number): TrackedObjectState | undefined {
    const track = this.byMarkIndex.get(markIndex);
    return track ? toPublicState(track) : undefined;
  }

  private updateTrack(
    track: InternalTrack,
    frame: TrackingFrame,
    globalShiftHint?: { dx: number; dy: number },
  ): void {
    track.justLost = false;
    const { width: frameW, height: frameH } = frame;
    const hintDx = globalShiftHint?.dx ?? 0;
    const hintDy = globalShiftHint?.dy ?? 0;

    // Predict center using damped velocity (or global hint on first jump from anchor)
    const predNormX = clampUnit(track.cx + (track.lost ? 0 : track.vx * 0.45) + hintDx);
    const predNormY = clampUnit(track.cy + (track.lost ? 0 : track.vy * 0.45) + hintDy);
    const predPxX = Math.round(predNormX * frameW);
    const predPxY = Math.round(predNormY * frameH);

    const baseW = Math.max(4, track.width * frameW * track.captureMargin);
    const baseH = Math.max(4, track.height * frameH * track.captureMargin);

    // Precompute coarse 8x8 integer offsets for each of the 3 scale factors
    const [s0, s1, s2] = this.scaleFactors;
    const scales = [s0, s1, s2];
    for (let si = 0; si < 3; si++) {
      const s = scales[si]!;
      const sw = baseW * s;
      const sh = baseH * s;
      const ox = this.coarseOffsetsX[si]!;
      const oy = this.coarseOffsetsY[si]!;
      for (let i = 0; i < COARSE_SIZE; i++) {
        const t = (i + 0.5) / COARSE_SIZE - 0.5;
        ox[i] = Math.round(t * sw);
        oy[i] = Math.round(t * sh);
      }
    }

    const searchScale = track.lost ? 1.25 : 1.0;
    const radiusX = Math.max(14, Math.round(frameW * this.searchRadius * searchScale));
    const radiusY = Math.max(12, Math.round(frameH * this.searchRadius * searchScale));
    const stride = this.coarseStride;

    const minX = Math.max(0, predPxX - radiusX);
    const maxX = Math.min(frameW - 1, predPxX + radiusX);
    const minY = Math.max(0, predPxY - radiusY);
    const maxY = Math.min(frameH - 1, predPxY + radiusY);

    // Stage 1: Coarse search across (x, y) and 3 scale factors using anti-aliased 8x8 patch.
    // Keep top 2 distinct spatial peaks so chroma / fine stage can disambiguate similar luma patterns.
    const useChromaCoarse =
      track.template.coarseYStd < 8 &&
      track.template.hasChroma &&
      (track.template.coarseUStd >= MIN_CHANNEL_STD || track.template.coarseVStd >= MIN_CHANNEL_STD);

    let peak1Score = -2;
    let peak1X = predPxX;
    let peak1Y = predPxY;
    let peak1Scale = 1;

    let peak2Score = -2;
    let peak2X = predPxX;
    let peak2Y = predPxY;
    let peak2Scale = 1;

    const minPeakSep = stride * 2;

    for (let si = 0; si < 3; si++) {
      const ox = this.coarseOffsetsX[si]!;
      const oy = this.coarseOffsetsY[si]!;
      const s = scales[si]!;
      const sw = baseW * s;
      const sh = baseH * s;
      const scalePrior = si === 1 ? 0 : 0.002;

      for (let sy = minY; sy <= maxY; sy += stride) {
        for (let sx = minX; sx <= maxX; sx += stride) {
          if (visibleFraction(sx, sy, sw, sh, frameW, frameH) < 0.45) continue;
          const distPenalty = (Math.abs(sx - predPxX) + Math.abs(sy - predPxY)) * 0.00025;
          const rawScore = scoreCoarseCandidate(frame, track.template, sx, sy, ox, oy, useChromaCoarse);
          const score = rawScore - distPenalty - scalePrior;

          if (score > peak1Score) {
            if (Math.abs(sx - peak1X) >= minPeakSep || Math.abs(sy - peak1Y) >= minPeakSep) {
              peak2Score = peak1Score;
              peak2X = peak1X;
              peak2Y = peak1Y;
              peak2Scale = peak1Scale;
            }
            peak1Score = score;
            peak1X = sx;
            peak1Y = sy;
            peak1Scale = si;
          } else if (
            score > peak2Score &&
            (Math.abs(sx - peak1X) >= minPeakSep || Math.abs(sy - peak1Y) >= minPeakSep)
          ) {
            peak2Score = score;
            peak2X = sx;
            peak2Y = sy;
            peak2Scale = si;
          }
        }
      }
    }

    // Stage 2: Stride-1 local refinement around top coarse peak(s) with luma + chroma 8x8.
    let bestMidX = peak1X;
    let bestMidY = peak1Y;
    let bestMidScale = peak1Scale;
    let bestMidScore = -2;

    const peaks =
      peak2Score > peak1Score - 0.12 && peak2Score > 0.2
        ? [
            { x: peak1X, y: peak1Y, si: peak1Scale },
            { x: peak2X, y: peak2Y, si: peak2Scale },
          ]
        : [{ x: peak1X, y: peak1Y, si: peak1Scale }];

    const refineR = Math.max(2, stride);
    for (let p = 0; p < peaks.length; p++) {
      const pk = peaks[p]!;
      const ox = this.coarseOffsetsX[pk.si]!;
      const oy = this.coarseOffsetsY[pk.si]!;
      const s = scales[pk.si]!;
      const sw = baseW * s;
      const sh = baseH * s;
      const rMinX = Math.max(0, pk.x - refineR);
      const rMaxX = Math.min(frameW - 1, pk.x + refineR);
      const rMinY = Math.max(0, pk.y - refineR);
      const rMaxY = Math.min(frameH - 1, pk.y + refineR);

      for (let sy = rMinY; sy <= rMaxY; sy++) {
        for (let sx = rMinX; sx <= rMaxX; sx++) {
          if (visibleFraction(sx, sy, sw, sh, frameW, frameH) < 0.45) continue;
          const score =
            scoreCoarseCandidate(frame, track.template, sx, sy, ox, oy, true) -
            (Math.abs(sx - predPxX) + Math.abs(sy - predPxY)) * 0.0002;
          if (score > bestMidScore) {
            bestMidScore = score;
            bestMidX = sx;
            bestMidY = sy;
            bestMidScale = pk.si;
          }
        }
      }
    }

    // Stage 3: Full 16x16 bilinear luma + chroma ZNCC over 3x3 neighborhood + all 3 scales.
    const midScaleFactor = scales[bestMidScale]!;
    let bestFineX = bestMidX;
    let bestFineY = bestMidY;
    let bestFineScore = -2;
    const gridScores = new Float32Array(9);

    for (let dy = -1; dy <= 1; dy++) {
      const sy = clampRange(bestMidY + dy, 0, frameH - 1);
      for (let dx = -1; dx <= 1; dx++) {
        const sx = clampRange(bestMidX + dx, 0, frameW - 1);
        const sc = scoreFineCandidate(
          frame,
          track.template,
          sx,
          sy,
          baseW * midScaleFactor,
          baseH * midScaleFactor,
          this.xCoords,
          this.yCoords,
        );
        gridScores[(dy + 1) * 3 + (dx + 1)] = sc;
        if (sc > bestFineScore) {
          bestFineScore = sc;
          bestFineX = sx;
          bestFineY = sy;
        }
      }
    }

    // Evaluate all 3 scale steps at (bestFineX, bestFineY) with full 16x16 bilinear ZNCC.
    const scoreAtS0 =
      bestMidScale === 0
        ? bestFineScore
        : scoreFineCandidate(frame, track.template, bestFineX, bestFineY, baseW * s0, baseH * s0, this.xCoords, this.yCoords);
    const scoreAtS1 =
      bestMidScale === 1
        ? bestFineScore
        : scoreFineCandidate(frame, track.template, bestFineX, bestFineY, baseW * s1, baseH * s1, this.xCoords, this.yCoords);
    const scoreAtS2 =
      bestMidScale === 2
        ? bestFineScore
        : scoreFineCandidate(frame, track.template, bestFineX, bestFineY, baseW * s2, baseH * s2, this.xCoords, this.yCoords);

    const bestScaleScore = Math.max(scoreAtS0, scoreAtS1, scoreAtS2);
    const winningScaleIdx = scoreAtS1 >= scoreAtS0 && scoreAtS1 >= scoreAtS2 ? 1 : scoreAtS2 >= scoreAtS0 ? 2 : 0;
    const winningScale = scales[winningScaleIdx]!;

    // Parabolic sub-pixel refinement at winning scale
    let scoreL: number;
    let scoreR: number;
    let scoreU: number;
    let scoreD: number;
    if (winningScaleIdx === bestMidScale && bestFineX === bestMidX && bestFineY === bestMidY) {
      scoreL = gridScores[3]!;
      scoreR = gridScores[5]!;
      scoreU = gridScores[1]!;
      scoreD = gridScores[7]!;
    } else {
      const sw = baseW * winningScale;
      const sh = baseH * winningScale;
      scoreL =
        bestFineX > 0
          ? scoreFineCandidate(frame, track.template, bestFineX - 1, bestFineY, sw, sh, this.xCoords, this.yCoords)
          : bestScaleScore;
      scoreR =
        bestFineX + 1 < frameW
          ? scoreFineCandidate(frame, track.template, bestFineX + 1, bestFineY, sw, sh, this.xCoords, this.yCoords)
          : bestScaleScore;
      scoreU =
        bestFineY > 0
          ? scoreFineCandidate(frame, track.template, bestFineX, bestFineY - 1, sw, sh, this.xCoords, this.yCoords)
          : bestScaleScore;
      scoreD =
        bestFineY + 1 < frameH
          ? scoreFineCandidate(frame, track.template, bestFineX, bestFineY + 1, sw, sh, this.xCoords, this.yCoords)
          : bestScaleScore;
    }

    const subDx = fitParabolicOffset(scoreL, bestScaleScore, scoreR);
    const subDy = fitParabolicOffset(scoreU, bestScaleScore, scoreD);
    const refinedPxX = clampRange(bestFineX + subDx, 0, frameW - 1);
    const refinedPxY = clampRange(bestFineY + subDy, 0, frameH - 1);

    const confidence = clampUnit(bestScaleScore);
    track.confidence = confidence;

    // Loss & recovery handling (strictly per-object)
    if (track.lost) {
      if (this.allowRecovery && confidence >= this.recoveryConfidence) {
        track.lost = false;
        track.lowConfidenceFrames = 0;
        track.cx = refinedPxX / frameW;
        track.cy = refinedPxY / frameH;
        track.vx = 0;
        track.vy = 0;
      } else {
        track.lowConfidenceFrames++;
        track.vx *= 0.5;
        track.vy *= 0.5;
      }
      return;
    }

    if (confidence < this.minConfidence) {
      track.lowConfidenceFrames++;
      track.vx *= 0.5;
      track.vy *= 0.5;
      if (track.lowConfidenceFrames >= this.lostAfterFrames) {
        track.lost = true;
        track.justLost = true;
      }
      return;
    }

    // Valid match: reset streak and apply smooth adaptive EMA damping
    track.lowConfidenceFrames = 0;

    const measuredCx = refinedPxX / frameW;
    const measuredCy = refinedPxY / frameH;
    const dxNorm = measuredCx - track.cx;
    const dyNorm = measuredCy - track.cy;
    const movePx = Math.hypot(dxNorm * frameW, dyNorm * frameH);

    // Adaptive EMA (1-Euro spirit): calm smoothing for micro-jitter, responsive on large confident moves
    const speedBoost = confidence >= 0.72 ? clampRange((movePx - 2.0) / 14.0, 0, 1) * (0.88 - this.positionSmoothing) : 0;
    const posAlpha = clampRange(this.positionSmoothing + speedBoost, this.positionSmoothing, 0.92);

    const prevCx = track.cx;
    const prevCy = track.cy;
    track.cx = clampUnit(track.cx + dxNorm * posAlpha);
    track.cy = clampUnit(track.cy + dyNorm * posAlpha);
    track.vx = track.vx * 0.5 + (track.cx - prevCx) * 0.5;
    track.vy = track.vy * 0.5 + (track.cy - prevCy) * 0.5;

    // Smooth parabolic scale update across the 3 scale steps
    let measuredScale = 1.0;
    if (confidence >= this.minConfidence + 0.05) {
      const fitted = fitParabolicScale(s0, s1, s2, scoreAtS0, scoreAtS1, scoreAtS2);
      // Deadband avoids breathing on static objects while tracking smooth gradual zooms
      const scaleDelta = Math.abs(fitted - 1.0);
      const scaleGain = bestScaleScore - scoreAtS1;
      if (scaleDelta >= 0.004 && (scaleGain >= -0.001 || scaleDelta >= 0.012)) {
        measuredScale = fitted;
      }
    }

    if (measuredScale !== 1.0) {
      const targetScale = clampRange(track.scale * measuredScale, this.minScale, this.maxScale);
      const nextScale = track.scale + (targetScale - track.scale) * this.scaleSmoothing;
      track.scale = nextScale;
      track.width = clampRange(track.initialRoi.width * nextScale, MIN_NORM_SIZE, MAX_NORM_SIZE);
      track.height = clampRange(track.initialRoi.height * nextScale, MIN_NORM_SIZE, MAX_NORM_SIZE);
    }

    // Cautious template refresh: only when match confidence is very high, motion & scale drift are small,
    // AND the live patch still agrees with the original anchor template (prevents long-term background drift).
    track.framesSinceRefresh++;
    if (
      track.framesSinceRefresh >= this.templateUpdateInterval &&
      confidence >= this.templateUpdateMinConfidence &&
      movePx <= 2.5 &&
      Math.abs(measuredScale - 1.0) <= 0.025
    ) {
      const anchorSw = Math.max(4, track.width * frameW * track.captureMargin);
      const anchorSh = Math.max(4, track.height * frameH * track.captureMargin);
      const anchorAgreement = scoreFineCandidate(
        frame,
        track.initialTemplate,
        track.cx * frameW,
        track.cy * frameH,
        anchorSw,
        anchorSh,
        this.xCoords,
        this.yCoords,
      );
      if (anchorAgreement >= 0.72) {
        const hasChroma = extractPatchInto(
          frame,
          track.cx * frameW,
          track.cy * frameH,
          anchorSw,
          anchorSh,
          this.patchSize,
          this.refreshY,
          this.refreshU,
          this.refreshV,
        );
        const rate = this.templateUpdateRate;
        const keep = 1 - rate;
        const n = this.patchSize * this.patchSize;
        for (let i = 0; i < n; i++) {
          track.template.yRaw[i] = track.template.yRaw[i]! * keep + this.refreshY[i]! * rate;
          if (hasChroma && track.template.hasChroma) {
            track.template.uRaw[i] = track.template.uRaw[i]! * keep + this.refreshU[i]! * rate;
            track.template.vRaw[i] = track.template.vRaw[i]! * keep + this.refreshV[i]! * rate;
          }
        }
        finalizeDescriptor(track.template, this.coarseScratch);
        track.framesSinceRefresh = 0;
      }
    }
  }
}
