import { canSendDataChannel } from './video-turn.js';
import type { ViewportRect } from './dom-snapshot.js';
import { encodeCanvasJpeg, encodeCanvasJpegWithBlob } from './screen-capture.js';
import { selectionBounds, type InkPoint } from './user-draw.js';
import {
  DEFAULT_TRACK_HEIGHT,
  DEFAULT_TRACK_WIDTH,
  downsampleLuma,
  MultiObjectTracker,
  readTrackingFrame,
  type ObjectTrackerOptions,
  type TrackedObjectState,
  type TrackingFrame,
  type TrackTargetInput,
} from './object-tracker.js';

export type VideoMarkAccent = 'primary' | 'take' | 'caution' | 'info';

export type VideoMark =
  | { kind: 'circle'; roi: ViewportRect; label?: string; step?: number; accent?: VideoMarkAccent }
  | { kind: 'arrow'; from: InkPoint; to: InkPoint; label?: string; accent?: VideoMarkAccent }
  | { kind: 'callout' | 'reticle'; at: InkPoint; label?: string; step?: number; accent?: VideoMarkAccent };

export interface VideoAROptions {
  /** Keep AR circles/arrows anchored smoothly across handheld motion via per-object 2D translation + scale tracking. */
  tracking?: boolean;
  /** Tracking loop cadence in ms when tracking is enabled. Default: 33 (~30 fps). */
  trackingIntervalMs?: number;
  /** Optional configuration overrides for MultiObjectTracker. */
  trackerOptions?: ObjectTrackerOptions;
  /** Called once when an individually tracked mark transitions to the lost state. */
  onTrackLost?: (index: number, mark: VideoMark) => void;
  onMarksChange?: (count: number) => void;
}

export type SceneFrame = { frameId: number; sceneSignature: Uint8Array; trackingFrame?: TrackingFrame };

const SCENE_WIDTH = 24;
const SCENE_HEIGHT = 16;
const SCENE_DELTA_THRESHOLD = 12;
const COARSE_SCENE_DELTA_THRESHOLD = 65;
const TILE_DELTA_THRESHOLD = 30;
const SCENE_TILE = 4;

export function computeSceneDelta(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length || !a.length) return Infinity;
  return a.reduce((total, value, i) => total + Math.abs(value - b[i]!), 0) / a.length;
}

/** Estimate normalized 2D translation (dx, dy) between an anchor scene grid and a live frame. */
export function estimateSceneShift(
  anchor: Uint8Array,
  live: Uint8Array,
  width = SCENE_WIDTH,
  height = SCENE_HEIGHT,
  maxShift = 4,
): { dx: number; dy: number; residual: number } {
  const expected = width * height;
  if (anchor.length !== expected || live.length !== expected) {
    return { dx: 0, dy: 0, residual: computeSceneDelta(anchor, live) };
  }
  let bestDx = 0;
  let bestDy = 0;
  let bestResidual = Infinity;
  for (let sy = -maxShift; sy <= maxShift; sy++) {
    const yStart = Math.max(0, -sy);
    const yEnd = Math.min(height, height - sy);
    for (let sx = -maxShift; sx <= maxShift; sx++) {
      const xStart = Math.max(0, -sx);
      const xEnd = Math.min(width, width - sx);
      let sum = 0;
      let count = 0;
      for (let y = yStart; y < yEnd; y++) {
        const aRow = y * width;
        const bRow = (y + sy) * width + sx;
        for (let x = xStart; x < xEnd; x++) {
          sum += Math.abs(anchor[aRow + x]! - live[bRow + x]!);
          count++;
        }
      }
      if (!count) continue;
      const residual = sum / count + (Math.abs(sx) + Math.abs(sy)) * 0.25;
      if (residual < bestResidual) {
        bestResidual = residual;
        bestDx = sx;
        bestDy = sy;
      }
    }
  }
  return { dx: bestDx / width, dy: bestDy / height, residual: bestResidual };
}

function sceneCanvas(doc: Document): HTMLCanvasElement {
  const canvas = doc.createElement('canvas');
  canvas.width = SCENE_WIDTH;
  canvas.height = SCENE_HEIGHT;
  return canvas;
}

function trackCanvas(doc: Document): HTMLCanvasElement {
  const canvas = doc.createElement('canvas');
  canvas.width = DEFAULT_TRACK_WIDTH;
  canvas.height = DEFAULT_TRACK_HEIGHT;
  return canvas;
}

function readSignature(canvas: HTMLCanvasElement, source: HTMLVideoElement | HTMLCanvasElement): Uint8Array | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    const { width, height } = canvas;
    ctx.drawImage(source, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    const signature = new Uint8Array(width * height);
    for (let i = 0; i < signature.length; i++) {
      const k = i * 4;
      signature[i] = Math.round(0.299 * data[k] + 0.587 * data[k + 1] + 0.114 * data[k + 2]);
    }
    return signature;
  } catch { return null; }
}

export class VideoSceneFence {
  private frameId = 0;
  private pending: SceneFrame | null = null;
  private marked: SceneFrame | null = null;

  get needsObservation(): boolean {
    return this.pending !== null || this.marked !== null;
  }

  capture(sceneSignature: Uint8Array): SceneFrame {
    return { frameId: ++this.frameId, sceneSignature };
  }

  beginLocate(frame: SceneFrame) {
    this.pending = frame;
  }

  finishLocate(frame: SceneFrame) {
    if (this.pending?.frameId === frame.frameId) this.pending = null;
  }

  canApplyLocate(frame: SceneFrame, live: SceneFrame | null): boolean {
    return this.pending?.frameId === frame.frameId && this.sameScene(frame, live);
  }

  bindMarks(frame: SceneFrame | null) {
    this.marked = frame;
  }

  observe(live: SceneFrame | null): boolean {
    if (this.pending && !this.sameScene(this.pending, live)) this.pending = null;
    if (!this.marked || this.sameScene(this.marked, live)) return false;
    this.marked = null;
    return true;
  }

  sameScene(frame: SceneFrame, live: SceneFrame | null): boolean {
    if (!live) return false;
    const a = frame.sceneSignature, b = live.sceneSignature;
    if (computeSceneDelta(a, b) > SCENE_DELTA_THRESHOLD) return false;
    // A moving box may occupy too little of the frame to change the global mean.
    if (a.length !== SCENE_WIDTH * SCENE_HEIGHT) return true;
    for (let y = 0; y < SCENE_HEIGHT; y += SCENE_TILE) {
      for (let x = 0; x < SCENE_WIDTH; x += SCENE_TILE) {
        let delta = 0;
        for (let dy = 0; dy < SCENE_TILE; dy++) {
          const start = (y + dy) * SCENE_WIDTH + x;
          for (let i = start; i < start + SCENE_TILE; i++) delta += Math.abs(a[i]! - b[i]!);
        }
        if (delta > TILE_DELTA_THRESHOLD * SCENE_TILE ** 2) return false;
      }
    }
    return true;
  }

  /** Handheld-tolerant scene continuity check (tolerates micro-tremor/auto-exposure, rejects genuine scene swaps). */
  sameCoarseScene(frame: SceneFrame, live: SceneFrame | null, maxDelta = COARSE_SCENE_DELTA_THRESHOLD): boolean {
    if (!live) return false;
    return computeSceneDelta(frame.sceneSignature, live.sceneSignature) <= maxDelta;
  }
}

const clamp = (x: number) => Math.min(1, Math.max(0, x));

export function videoContentRect(videoWidth: number, videoHeight: number, frame: ViewportRect, fit = 'contain'): ViewportRect {
  if (!videoWidth || !videoHeight) return frame;
  if (fit === 'fill') return frame;
  const sx = frame.width / videoWidth, sy = frame.height / videoHeight;
  const scale = fit === 'cover' ? Math.max(sx, sy) : fit === 'none' ? 1 :
    fit === 'scale-down' ? Math.min(1, sx, sy) : Math.min(sx, sy);
  const width = videoWidth * scale, height = videoHeight * scale;
  return { x: frame.x + (frame.width - width) / 2, y: frame.y + (frame.height - height) / 2, width, height };
}

export function normalizeVideoPoint(point: InkPoint, content: ViewportRect): InkPoint {
  return { x: clamp((point.x - content.x) / content.width), y: clamp((point.y - content.y) / content.height) };
}

export function projectVideoPoint(point: InkPoint, content: ViewportRect): InkPoint {
  return { x: content.x + point.x * content.width, y: content.y + point.y * content.height };
}

const ACCENT_PALETTE: Record<VideoMarkAccent, { stroke: string; glow: string; pill: string; badge: string }> = {
  primary: { stroke: '#ff9f72', glow: '#f85b22', pill: 'rgba(28, 20, 16, 0.92)', badge: '#ea580c' },
  take: { stroke: '#34d399', glow: '#059669', pill: 'rgba(6, 78, 59, 0.94)', badge: '#059669' },
  caution: { stroke: '#fbbf24', glow: '#d97706', pill: 'rgba(120, 53, 15, 0.94)', badge: '#d97706' },
  info: { stroke: '#60a5fa', glow: '#2563eb', pill: 'rgba(30, 58, 138, 0.94)', badge: '#2563eb' },
};

export class VideoAR {
  private readonly resize: ResizeObserver;
  private marks: VideoMark[] = [];
  private raf = 0;
  private animProgress = 1;
  private readonly scene = new VideoSceneFence();
  private readonly sceneCanvas: HTMLCanvasElement;
  private readonly trackCanvas: HTMLCanvasElement | null;
  private readonly objectTracker: MultiObjectTracker;
  private readonly sceneTimer: ReturnType<typeof setInterval>;
  private readonly tracking: boolean;
  private readonly trackingIntervalMs: number;
  private readonly onMarksChange?: (count: number) => void;
  private readonly onTrackLost?: (index: number, mark: VideoMark) => void;
  private anchorFrame: SceneFrame | null = null;
  private trackOffset: InkPoint = { x: 0, y: 0 };
  private lostTicks = 0;
  private readonly lastRenderedStates = new Map<
    number,
    { x: number; y: number; width: number; height: number; lost: boolean }
  >();

  constructor(readonly video: HTMLVideoElement, readonly canvas: HTMLCanvasElement, options: VideoAROptions = {}) {
    canvas.style.pointerEvents = 'none';
    this.tracking = Boolean(options.tracking);
    this.trackingIntervalMs = Math.max(16, Math.round(options.trackingIntervalMs ?? 33));
    this.onMarksChange = options.onMarksChange;
    this.onTrackLost = options.onTrackLost;
    this.sceneCanvas = sceneCanvas(video.ownerDocument);
    this.trackCanvas = this.tracking ? trackCanvas(video.ownerDocument) : null;
    this.objectTracker = new MultiObjectTracker(options.trackerOptions);
    this.sceneTimer = setInterval(() => {
      if (this.scene.needsObservation || (this.tracking && this.marks.length > 0)) this.observeLiveFrame();
    }, this.tracking ? this.trackingIntervalMs : 120);
    this.resize = new ResizeObserver(() => this.render(this.animProgress));
    this.resize.observe(video);
    video.addEventListener('resize', this.redraw);
  }

  hasMarks(): boolean {
    return this.marks.length > 0;
  }

  /** Return the latest independent per-object tracker states for active circle ROIs. */
  getTrackedStates(): readonly TrackedObjectState[] {
    return this.objectTracker.getStates();
  }

  contentRect(): ViewportRect {
    const r = this.video.getBoundingClientRect();
    const style = getComputedStyle(this.video);
    const content = videoContentRect(this.video.videoWidth, this.video.videoHeight,
      { x: r.left, y: r.top, width: r.width, height: r.height }, style.objectFit);
    const [x, y] = style.objectPosition.split(' ');
    if (x?.endsWith('%')) content.x = r.left + (r.width - content.width) * parseFloat(x) / 100;
    if (y?.endsWith('%')) content.y = r.top + (r.height - content.height) * parseFloat(y) / 100;
    return content;
  }

  captureScene(source: HTMLVideoElement | HTMLCanvasElement): SceneFrame | null {
    if (source === this.video && (this.video.readyState < 2 || this.video.paused || !this.video.videoWidth)) return null;
    if (this.tracking && this.trackCanvas) {
      const trackingFrame = readTrackingFrame(this.trackCanvas, source);
      if (trackingFrame) {
        const signature = downsampleLuma(
          trackingFrame.luma,
          trackingFrame.width,
          trackingFrame.height,
          SCENE_WIDTH,
          SCENE_HEIGHT,
        );
        const frame = this.scene.capture(signature);
        frame.trackingFrame = trackingFrame;
        return frame;
      }
    }
    const signature = readSignature(this.sceneCanvas, source);
    return signature ? this.scene.capture(signature) : null;
  }

  beginLocate(frame: SceneFrame) {
    this.scene.beginLocate(frame);
    if (!this.tracking) this.observeLiveFrame();
  }

  finishLocate(frame: SceneFrame) {
    this.scene.finishLocate(frame);
  }

  canApplyLocate(frame: SceneFrame, opts?: { coarse?: boolean }): boolean {
    const live = this.captureScene(this.video);
    if (opts?.coarse || this.tracking) {
      if (!live) return false;
      const shift = estimateSceneShift(frame.sceneSignature, live.sceneSignature);
      return shift.residual <= 52 || this.scene.sameCoarseScene(frame, live);
    }
    if (this.scene.observe(live)) this.setMarks([]);
    return this.scene.canApplyLocate(frame, live);
  }

  matchesLiveScene(frame: SceneFrame): boolean {
    return this.scene.sameScene(frame, this.observeLiveFrame());
  }

  matchesCoarseScene(frame: SceneFrame, maxDelta?: number): boolean {
    return this.scene.sameCoarseScene(frame, this.captureScene(this.video), maxDelta);
  }

  private snapshotRenderedStates(): void {
    this.lastRenderedStates.clear();
    const states = this.objectTracker.getStates();
    for (let i = 0; i < states.length; i++) {
      const st = states[i]!;
      this.lastRenderedStates.set(st.markIndex, {
        x: st.roi.x,
        y: st.roi.y,
        width: st.roi.width,
        height: st.roi.height,
        lost: st.lost,
      });
    }
  }

  private observeLiveFrame(): SceneFrame | null {
    const live = this.captureScene(this.video);
    if (this.tracking) {
      if (!this.marks.length || !live) return live;

      let needsRender = false;
      let hasNonCircleMarks = false;
      for (let i = 0; i < this.marks.length; i++) {
        if (this.marks[i]!.kind !== 'circle') {
          hasNonCircleMarks = true;
          break;
        }
      }

      // Global scene shift fallback (primary tracker for arrow/callout/reticle marks)
      let globalLost = false;
      if (this.anchorFrame) {
        const shift = estimateSceneShift(this.anchorFrame.sceneSignature, live.sceneSignature);
        if (shift.residual > 54) {
          if (++this.lostTicks >= 4) globalLost = true;
        } else {
          this.lostTicks = 0;
          const nextX = this.trackOffset.x + (shift.dx - this.trackOffset.x) * 0.55;
          const nextY = this.trackOffset.y + (shift.dy - this.trackOffset.y) * 0.55;
          if (Math.abs(nextX - this.trackOffset.x) > 0.002 || Math.abs(nextY - this.trackOffset.y) > 0.002) {
            this.trackOffset = { x: nextX, y: nextY };
            if (hasNonCircleMarks || this.objectTracker.count === 0) needsRender = true;
          }
        }
      }

      // Per-object independent 2D translation + scale tracking for circle ROIs
      if (this.objectTracker.count > 0 && live.trackingFrame) {
        const states = this.objectTracker.update(live.trackingFrame);
        let activeCircleCount = 0;
        for (let i = 0; i < states.length; i++) {
          const st = states[i]!;
          if (!st.lost) activeCircleCount++;
          if (st.justLost) {
            const lostMark = this.marks[st.markIndex];
            if (lostMark) this.onTrackLost?.(st.markIndex, lostMark);
            needsRender = true;
          }
          const prev = this.lastRenderedStates.get(st.markIndex);
          if (
            !prev ||
            prev.lost !== st.lost ||
            Math.abs(st.roi.x - prev.x) > 0.001 ||
            Math.abs(st.roi.y - prev.y) > 0.001 ||
            Math.abs(st.roi.width - prev.width) > 0.001 ||
            Math.abs(st.roi.height - prev.height) > 0.001
          ) {
            needsRender = true;
          }
        }
        this.snapshotRenderedStates();

        const noSurvivingNonCircles = !hasNonCircleMarks || globalLost;
        if (activeCircleCount === 0 && noSurvivingNonCircles) {
          this.setMarks([]);
          return live;
        }
      } else if (globalLost) {
        this.setMarks([]);
        return live;
      }

      if (needsRender) this.render(this.animProgress);
      return live;
    }
    if (this.scene.observe(live)) this.setMarks([]);
    return live;
  }

  setMarks(marks: VideoMark[], frame?: SceneFrame, opts?: { coarse?: boolean }): boolean {
    const nextMarks = marks.slice(0, 12);
    if (nextMarks.length) {
      const live = this.captureScene(this.video);
      const ok = (opts?.coarse || this.tracking)
        ? (!frame || !live || estimateSceneShift(frame.sceneSignature, live.sceneSignature).residual <= 56 || this.scene.sameCoarseScene(frame, live))
        : (!!frame && this.scene.sameScene(frame, live));
      if (!ok) return false;
      this.anchorFrame = frame ?? live ?? null;
      this.trackOffset = frame && live && this.tracking
        ? (() => {
            const s = estimateSceneShift(frame.sceneSignature, live.sceneSignature);
            return s.residual <= 48 ? { x: s.dx, y: s.dy } : { x: 0, y: 0 };
          })()
        : { x: 0, y: 0 };
      this.lostTicks = 0;

      this.objectTracker.clear();
      this.lastRenderedStates.clear();
      if (this.tracking) {
        const targets: TrackTargetInput[] = [];
        for (let i = 0; i < nextMarks.length; i++) {
          const m = nextMarks[i]!;
          if (m.kind === 'circle') targets.push({ markIndex: i, roi: m.roi });
        }
        const anchorTrackFrame = frame?.trackingFrame ?? live?.trackingFrame ?? null;
        if (targets.length > 0 && anchorTrackFrame) {
          this.objectTracker.init(anchorTrackFrame, targets);
          if (frame?.trackingFrame && live?.trackingFrame && frame.trackingFrame !== live.trackingFrame) {
            this.objectTracker.update(live.trackingFrame, { dx: this.trackOffset.x, dy: this.trackOffset.y });
          }
          this.snapshotRenderedStates();
        }
      }
    } else {
      this.anchorFrame = null;
      this.trackOffset = { x: 0, y: 0 };
      this.lostTicks = 0;
      this.objectTracker.clear();
      this.lastRenderedStates.clear();
    }
    this.scene.bindMarks(nextMarks.length && frame && !this.tracking ? frame : null);
    this.marks = nextMarks;
    this.onMarksChange?.(this.marks.length);
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.raf);
    const reducedMotion =
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion || !nextMarks.length || typeof requestAnimationFrame !== 'function') {
      this.animProgress = 1;
      this.render(1);
    } else {
      const start = performance.now();
      const draw = (now: number) => {
        const t = Math.min(1, (now - start) / 220);
        this.animProgress = 1 - (1 - t) ** 3;
        this.render(this.animProgress);
        if (t < 1) this.raf = requestAnimationFrame(draw);
      };
      this.animProgress = 0;
      this.raf = requestAnimationFrame(draw);
    }
    return true;
  }

  private redraw = () => this.render(this.animProgress);

  private render(progress: number) {
    const bounds = this.canvas.getBoundingClientRect();
    const scale = Math.min(2, (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1);
    const { width, height } = bounds;
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const content = this.contentRect();
    content.x -= bounds.left;
    content.y -= bounds.top;
    const shiftPoint = (p: InkPoint): InkPoint => ({
      x: clamp(p.x + this.trackOffset.x),
      y: clamp(p.y + this.trackOffset.y),
    });
    const point = (p: InkPoint) => projectVideoPoint(shiftPoint(p), content);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < this.marks.length; i++) {
      const mark = this.marks[i]!;
      const tracked = mark.kind === 'circle' && this.tracking ? this.objectTracker.getByMarkIndex(i) : undefined;
      if (tracked?.lost) continue;
      const palette = ACCENT_PALETTE[mark.accent ?? 'primary'] ?? ACCENT_PALETTE.primary;
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = palette.stroke;
      ctx.shadowBlur = 11;
      ctx.shadowColor = palette.glow;
      ctx.globalAlpha = progress;
      ctx.beginPath();
      let at: InkPoint;
      if (mark.kind === 'circle') {
        const r = tracked ? tracked.roi : mark.roi;
        const center = tracked
          ? projectVideoPoint({ x: clamp(r.x + r.width / 2), y: clamp(r.y + r.height / 2) }, content)
          : point({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
        const rx = Math.max(14, r.width * content.width / 2 + 8);
        const ry = Math.max(14, r.height * content.height / 2 + 8);
        ctx.ellipse(center.x, center.y, rx, ry, 0, -Math.PI / 2, progress * 2 * Math.PI - Math.PI / 2);
        at = { x: center.x, y: center.y - ry };
      } else if (mark.kind === 'arrow') {
        const from = point(mark.from), to = point(mark.to);
        at = { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress };
        const angle = Math.atan2(to.y - from.y, to.x - from.x);
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(at.x, at.y);
        for (const wing of [-0.5, 0.5]) {
          ctx.moveTo(at.x, at.y);
          ctx.lineTo(at.x - 15 * Math.cos(angle + wing), at.y - 15 * Math.sin(angle + wing));
        }
      } else {
        at = point(mark.at);
        ctx.arc(at.x, at.y, mark.kind === 'reticle' ? 18 : 7, 0, Math.PI * 2);
      }
      ctx.stroke();

      const stepText = mark.kind !== 'arrow' && mark.step ? String(mark.step) : '';
      const labelText = (mark.label ?? '').trim().slice(0, 40);
      if (!stepText && !labelText) continue;
      ctx.shadowBlur = 0;
      ctx.font = '600 14px system-ui, -apple-system, sans-serif';
      const badgeW = stepText ? 22 : 0;
      const gap = stepText && labelText ? 6 : 0;
      const textW = labelText ? ctx.measureText(labelText).width : 0;
      const padX = labelText ? 10 : 4;
      const boxWidth = Math.min(width - 12, padX * 2 + badgeW + gap + textW);
      const boxHeight = 30;
      const x = Math.max(6, Math.min(at.x - boxWidth / 2, width - boxWidth - 6));
      const y = at.y - boxHeight - 8 >= 8 ? at.y - boxHeight - 8 : Math.min(height - boxHeight - 8, at.y + 10);
      ctx.fillStyle = palette.pill;
      ctx.beginPath();
      ctx.roundRect(x, y, boxWidth, boxHeight, 15);
      ctx.fill();
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = palette.stroke;
      ctx.stroke();
      let cursor = x + padX;
      if (stepText) {
        ctx.fillStyle = palette.badge;
        ctx.beginPath();
        ctx.arc(cursor + 11, y + boxHeight / 2, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = '700 13px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(stepText, cursor + 11, y + boxHeight / 2 + 0.5);
        ctx.textAlign = 'start';
        ctx.textBaseline = 'alphabetic';
        cursor += badgeW + gap;
      }
      if (labelText) {
        ctx.fillStyle = '#fff';
        ctx.font = '600 14px system-ui, -apple-system, sans-serif';
        ctx.fillText(labelText, cursor, y + 20, Math.max(20, x + boxWidth - cursor - padX));
      }
    }
    ctx.globalAlpha = 1;
  }

  async select(points: readonly InkPoint[]): Promise<{ roi: ViewportRect; imageUrl?: string; scene?: SceneFrame } | null> {
    const content = this.contentRect();
    if (!points.length || !this.video.videoWidth || !content.width || !content.height) return null;
    const bounds = selectionBounds(points, points.length <= 2 ? 42 : 10);
    const a = normalizeVideoPoint(bounds, content);
    const b = normalizeVideoPoint({ x: bounds.x + bounds.width, y: bounds.y + bounds.height }, content);
    const roi = { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y };
    if (roi.width <= 0 || roi.height <= 0) return null;
    const frame = this.captureScene(this.video);
    if (frame) this.setMarks([{ kind: 'reticle', at: { x: roi.x + roi.width / 2, y: roi.y + roi.height / 2 } }], frame);
    const srcW = roi.width * this.video.videoWidth, srcH = roi.height * this.video.videoHeight;
    const scale = Math.min(1, 420 / Math.max(srcW, srcH));
    const crop = this.video.ownerDocument.createElement('canvas');
    crop.width = Math.max(1, Math.round(srcW * scale));
    crop.height = Math.max(1, Math.round(srcH * scale));
    const ctx = crop.getContext('2d');
    ctx?.drawImage(this.video, roi.x * this.video.videoWidth, roi.y * this.video.videoHeight, srcW, srcH, 0, 0, crop.width, crop.height);
    return { roi, imageUrl: await encodeCanvasJpeg(crop), scene: frame ?? undefined };
  }

  destroy(): void {
    clearInterval(this.sceneTimer);
    this.resize.disconnect();
    this.video.removeEventListener('resize', this.redraw);
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.raf);
    this.objectTracker.clear();
    this.lastRenderedStates.clear();
    this.marks = [];
    this.render(1);
  }
}

export interface KeyframeSamplerOptions {
  minIntervalMs?: number;
  pollIntervalMs?: number;
  settleMs?: number;
  changeThreshold?: number;
  stableThreshold?: number;
  shouldPause?: () => boolean;
  onStats?: (stats: KeyframeSamplerStats) => void;
}

export interface KeyframeSamplerStats {
  deltaFromEmitted: number;
  deltaFromPrevious: number;
  stableMs: number;
  emitted: boolean;
}

export function sampleVideoKeyframes(
  video: HTMLVideoElement, onChange: () => void, options: KeyframeSamplerOptions = {},
): () => void {
  const canvas = sceneCanvas(video.ownerDocument);
  let emitted: Uint8Array | null = null;
  let previous: Uint8Array | null = null;
  let emittedAt = -Infinity;
  let stableSince = 0;
  const timer = setInterval(() => {
    if (video.readyState < 2 || video.paused || video.ownerDocument.hidden || options.shouldPause?.()) {
      previous = null;
      return;
    }
    const current = readSignature(canvas, video);
    if (!current) {
      previous = null;
      return;
    }
    const now = performance.now();
    const deltaFromPrevious = previous ? computeSceneDelta(current, previous) : Infinity;
    const deltaFromEmitted = emitted ? computeSceneDelta(current, emitted) : Infinity;
    if (!previous || deltaFromPrevious > (options.stableThreshold ?? 6)) stableSince = now;
    previous = current;
    const stableMs = now - stableSince;
    const emit = deltaFromEmitted >= (options.changeThreshold ?? 12) && stableMs >= (options.settleMs ?? 300) &&
      now - emittedAt >= (options.minIntervalMs ?? 5000);
    if (emit) {
      emitted = current;
      emittedAt = now;
      onChange();
    }
    options.onStats?.({ deltaFromPrevious, deltaFromEmitted, stableMs, emitted: emit });
  }, Math.max(1, options.pollIntervalMs ?? 150));
  return () => clearInterval(timer);
}

export interface TurnPhotoOptions {
  maxWaitMs?: number;
  settleMs?: number;
  pollIntervalMs?: number;
  stableThreshold?: number;
  minLuma?: number;
  previewMaxWidth?: number;
  previewQuality?: number;
  /** Byte limit for the full ASCII data URL, including its prefix and base64 expansion. */
  previewMaxBytes?: number;
  includeHighRes?: boolean;
  highResMaxWidth?: number;
  highResQuality?: number;
}

export interface TurnPhotoCapture {
  preview: string;
  highRes?: string;
  highResBlob?: Blob;
  sceneSignature: Uint8Array;
  meanLuma: number;
  /** Dimensions of the camera frame before resizing. */
  width: number;
  height: number;
  settled: boolean;
  /** Time spent waiting for the frame, excluding JPEG encoding. */
  waitMs: number;
}

function scaledFrame(source: HTMLCanvasElement, maxWidth: number): HTMLCanvasElement | null {
  const canvas = source.ownerDocument.createElement('canvas');
  canvas.width = Math.max(1, Math.min(source.width, Math.floor(maxWidth)));
  canvas.height = Math.max(1, Math.round(source.height * canvas.width / source.width));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Measure the UTF-8 bytes of the exact Realtime event the caller will send. */
export async function fitTurnFrameForDataChannel(
  source: HTMLCanvasElement,
  opts: {
    targetMaxWidth?: number; targetQuality?: number; maxEventBytes?: number;
    minWidth?: number; minQuality?: number; wrapEvent?: (dataUrl: string) => unknown;
    channel?: Pick<RTCDataChannel, 'readyState' | 'bufferedAmount'> | null;
  } = {},
): Promise<{ dataUrl: string; width: number; height: number; quality: number; bytes: number } | null> {
  const maxBytes = opts.maxEventBytes ?? 56_000;
  let width = Math.min(source.width, Math.floor(opts.targetMaxWidth ?? 768));
  const quality = opts.targetQuality ?? 0.72;
  const minQuality = Math.min(quality, opts.minQuality ?? 0.32);
  const minWidth = Math.min(width, Math.max(1, Math.floor(opts.minWidth ?? 160)));
  if (!source.height || !Number.isSafeInteger(width) || width < 1 || !Number.isFinite(minWidth) ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || !(quality >= 0 && quality <= 1 && minQuality >= 0)) return null;
  const wrap = opts.wrapEvent ?? ((image_url: string) => ({
    type: 'conversation.item.create',
    item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url }] },
  }));
  const encoder = new TextEncoder();
  while (true) {
    if (opts.channel !== undefined && !canSendDataChannel(opts.channel, 0)) return null;
    const canvas = scaledFrame(source, width);
    if (!canvas) return null;
    for (let q = quality; ; q = Math.max(minQuality, q - 0.14)) {
      const dataUrl = await encodeCanvasJpeg(canvas, maxBytes, q);
      if (dataUrl) {
        const bytes = encoder.encode(JSON.stringify(wrap(dataUrl))).byteLength;
        if (bytes <= maxBytes && (opts.channel === undefined || canSendDataChannel(opts.channel, bytes))) {
          return { dataUrl, width: canvas.width, height: canvas.height, quality: q, bytes };
        }
      }
      if (q === minQuality) break;
    }
    if (width === minWidth) return null;
    width = Math.max(minWidth, Math.floor(width * 0.75));
  }
}

async function encodePreview(source: HTMLCanvasElement, opts: TurnPhotoOptions): Promise<string | undefined> {
  let width = opts.previewMaxWidth ?? 480;
  let quality = opts.previewQuality ?? 0.48;
  while (width >= 1) {
    const canvas = scaledFrame(source, width);
    if (!canvas) return;
    const preview = await encodeCanvasJpeg(canvas, opts.previewMaxBytes ?? 480_000, quality);
    if (preview) return preview;
    if (canvas.width === 1) return;
    width = Math.max(1, Math.floor(canvas.width * 0.72));
    quality = Math.max(0.18, quality * 0.85);
  }
}

/** Keep the latest non-black frame, even if the camera goes dark before the deadline. */
export async function captureTurnPhoto(video: HTMLVideoElement, opts: TurnPhotoOptions = {}): Promise<TurnPhotoCapture | null> {
  const doc = video.ownerDocument;
  const probe = sceneCanvas(doc);
  let scratch = doc.createElement('canvas');
  let chosen = doc.createElement('canvas');
  let signature: Uint8Array | null = null;
  let previous: Uint8Array | null = null;
  let meanLuma = 0;
  const started = performance.now();
  const deadline = started + Math.max(0, opts.maxWaitMs ?? 800);
  let stableSince = started;
  let settled = false;
  while (true) {
    const now = performance.now();
    let current: Uint8Array | null = null;
    if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
      if (scratch.width !== video.videoWidth) scratch.width = video.videoWidth;
      if (scratch.height !== video.videoHeight) scratch.height = video.videoHeight;
      const ctx = scratch.getContext('2d');
      if (!ctx) return null;
      try {
        // Read this camera frame once. Its signature and both JPEGs use these exact pixels.
        ctx.drawImage(video, 0, 0);
        current = readSignature(probe, scratch);
      } catch { /* The camera can become unavailable between frames. */ }
    }
    if (current) {
      const luma = current.reduce((sum, value) => sum + value, 0) / current.length;
      if (luma < (opts.minLuma ?? 4)) current = null;
      else {
        if (!previous || computeSceneDelta(previous, current) > (opts.stableThreshold ?? 8)) stableSince = now;
        [chosen, scratch] = [scratch, chosen];
        signature = current;
        meanLuma = luma;
        settled = now - stableSince >= (opts.settleMs ?? 220);
      }
    }
    previous = current;
    const remaining = deadline - performance.now();
    if (settled || remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(1, opts.pollIntervalMs ?? 80), remaining)));
  }

  if (!signature) return null;
  const waitMs = performance.now() - started;
  const preview = await encodePreview(chosen, opts);
  if (!preview) return null;
  const photo: TurnPhotoCapture = {
    preview, sceneSignature: signature, meanLuma, width: chosen.width, height: chosen.height, settled, waitMs,
  };
  if (opts.includeHighRes) {
    const canvas = scaledFrame(chosen, opts.highResMaxWidth ?? 1280);
    if (!canvas) return null;
    const jpeg = await encodeCanvasJpegWithBlob(canvas, Infinity, opts.highResQuality ?? 0.85);
    if (!jpeg) return null;
    photo.highRes = jpeg.dataUrl;
    photo.highResBlob = jpeg.blob;
  }
  return photo;
}

export function readVideoMarks(raw: unknown): VideoMark[] | undefined {
  if (!Array.isArray(raw) || raw.length > 12) return;
  const unit = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;
  const point = (p: unknown): p is InkPoint => Boolean(p && typeof p === 'object' &&
    unit((p as InkPoint).x) && unit((p as InkPoint).y));
  const valid = (mark: unknown): mark is VideoMark => {
    if (!mark || typeof mark !== 'object') return false;
    const m = mark as Record<string, unknown>;
    if (m.label !== undefined && typeof m.label !== 'string') return false;
    if (m.accent !== undefined && !['primary', 'take', 'caution', 'info'].includes(String(m.accent))) return false;
    if (m.step !== undefined && (!Number.isInteger(m.step) || Number(m.step) < 1 || Number(m.step) > 99)) return false;
    if (m.kind === 'callout') return point(m.at);
    if (m.kind === 'arrow') return point(m.from) && point(m.to);
    const r = m.roi as ViewportRect | undefined;
    return m.kind === 'circle' && !!r && point(r) && unit(r.width) && unit(r.height) &&
      r.width > 0 && r.height > 0 && r.x + r.width <= 1 && r.y + r.height <= 1;
  };
  return raw.every(valid) ? raw : undefined;
}
