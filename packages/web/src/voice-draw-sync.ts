// Synchronized Draw-While-Speaking Choreography Engine for @leclicky/web.
// Locks hand-drawn SVG strokes (circles, underlines, cross-element curved arrows, callouts,
// spotlights, and progressive Whiteboard SketchBoard beats) directly to live audio playback
// duration, speechSynthesis word boundaries, or streaming Realtime transcript deltas —
// with a glowing moving pen-tip cursor (SVGPathElement.getPointAtLength) and <50 ms barge-in stop.

import type { GlobalPoint as Pt, GlobalRect as Rect } from '@leclicky/core/contracts';
import {
  INK,
  LOOK,
  arrowGeometry,
  boundsOf,
  center,
  clamp,
  easeOutDraw,
  ellipseRing,
  estimateTextWidth,
  pillSize,
  placeLabel,
  quadPoint,
  smoothPath,
  truncateLabel,
} from '@leclicky/core/overlay/geometry';
import type { SketchAccent, SketchIcon } from '@leclicky/core/visual';
import { getTextLineRects, resolveTargetElement } from './dom-snapshot.js';
import type { FocusColor, WebOverlayEngine } from './overlay-engine.js';
import type { WebWhiteboard } from './whiteboard.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PEN_STYLE_ID = 'openclicky-voice-draw-sync-styles';

export type ChoreographedDrawAction =
  | {
      kind: 'circle' | 'underline' | 'callout' | 'spotlight';
      target: string;
      label?: string;
      color?: FocusColor;
    }
  | {
      kind: 'arrow';
      from: string;
      to: string;
      label?: string;
      color?: FocusColor;
    }
  | {
      kind: 'sketch_beat';
      title: string;
      subtitle?: string;
      icon?: SketchIcon;
      badge?: string;
      accent?: SketchAccent;
    }
  | {
      kind: 'clear';
    };

export interface ChoreographedBeat {
  say: string;
  cueWord?: string;
  draw: ChoreographedDrawAction;
}

export interface CueOffsetResult {
  /** Normalized offset 0..1 into the utterance where drawing begins. */
  startRatio: number;
  /** Normalized portion 0..1 of the utterance over which the stroke traces. */
  drawRatio: number;
  /** Normalized character index in `say` where `cueWord` was found (-1 if not found / omitted). */
  charIndex: number;
  /** Estimated utterance duration in ms when real audio metadata isn't available yet. */
  estimatedDurationMs: number;
}

export interface TranscriptCueItem {
  id?: string;
  cueWord?: string;
  draw: ChoreographedDrawAction;
  onFire?: () => void;
}

export interface TranscriptCueWatcherOptions {
  onTrigger?: (item: TranscriptCueItem) => void;
}

export interface PrefetchedAudioClip {
  url: string;
  revoke?: () => void;
}

export interface VoiceDrawChoreographerOptions {
  overlay?: WebOverlayEngine;
  whiteboard?: WebWhiteboard;
  container?: HTMLElement;
  resolveTarget?: (query: string) => Element | null;
  /** Server TTS endpoint returning audio/* or { url }. Default: '/api/voice/speak'. Pass null to disable server TTS. */
  speakEndpoint?: string | null;
  /** Optional custom fetch override (useful for tests or custom headers). */
  fetchImpl?: typeof fetch;
  /** Prefer browser speechSynthesis (zero API key offline mode) over server TTS. Default: false. */
  preferSpeechSynthesis?: boolean;
  /** Default speech language (e.g. 'en-US', 'fr-FR'). */
  lang?: string;
  /** Optional audio element factory (for tests). */
  createAudio?: () => HTMLAudioElement;
  /** Optional time scale multiplier (e.g. 0.05 in unit tests) for timed fallback animations. Default: 1. */
  fallbackTimeScale?: number;
  /** Invoked when a beat starts speaking + drawing. */
  onBeatStart?: (index: number, beat: ChoreographedBeat) => void;
  /** Invoked when a beat finishes. */
  onBeatEnd?: (index: number, beat: ChoreographedBeat) => void;
  /** Invoked with live spoken text for HUD captions. */
  onCaption?: (text: string) => void;
  /** Invoked when local audio playback starts/stops so Realtime mic echo-guard stays locked. */
  onEchoGuardChange?: (active: boolean) => void;
}

export interface ChoreographerPlayOptions {
  signal?: AbortSignal;
  title?: string;
  lang?: string;
  preferSpeechSynthesis?: boolean;
  /** Clear existing marks before starting the sequence. Default: false. */
  clearFirst?: boolean;
}

export interface ChoreographerPlayResult {
  completed: boolean;
  aborted: boolean;
  /** True only when at least one beat actually produced audio via <audio> or speechSynthesis (false on silent timer fallback). */
  spoken: boolean;
  /** Number of beats that actually played audio (0 when every beat fell back to the silent timer). */
  spokenBeats: number;
  beatsCompleted: number;
  totalBeats: number;
  sketchBlockId?: string;
}

const COLOR_HEX: Record<FocusColor, string> = {
  ember: '#E8590C',
  teal: '#0F766E',
  blue: '#2563EB',
  amber: '#D97706',
  violet: '#7C3AED',
};

function normalizeForCue(input: string): string {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Pure helper computing exact normalized stroke start/duration ratios from `say` and optional `cueWord`.
 * Guarantees drawing starts right when `cueWord` is spoken and finishes smoothly before the beat ends.
 */
export function computeCueOffset(say: string, cueWord?: string): CueOffsetResult {
  const cleanSay = String(say ?? '').trim();
  const words = cleanSay ? cleanSay.split(/\s+/).filter(Boolean) : [];
  const estimatedDurationMs = clamp(Math.round((Math.max(1, words.length) / 2.65) * 1000), 900, 12_000);

  const cleanCue = String(cueWord ?? '').trim();
  if (!cleanSay || !cleanCue) {
    return {
      startRatio: 0.04,
      drawRatio: 0.78,
      charIndex: -1,
      estimatedDurationMs,
    };
  }

  const normSay = normalizeForCue(cleanSay);
  const normCue = normalizeForCue(cleanCue);
  let charIndex = -1;

  if (normCue) {
    const wordBoundary = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(normCue)}(?:$|[^\\p{L}\\p{N}])`, 'u');
    const wbMatch = wordBoundary.exec(normSay);
    if (wbMatch) {
      const offsetInMatch = wbMatch[0].indexOf(normCue);
      charIndex = wbMatch.index + Math.max(0, offsetInMatch);
    } else {
      charIndex = normSay.indexOf(normCue);
    }
  }

  if (charIndex < 0) {
    return {
      startRatio: 0.04,
      drawRatio: 0.78,
      charIndex: -1,
      estimatedDurationMs,
    };
  }

  const startRatio = clamp(charIndex / Math.max(1, normSay.length), 0, 0.82);
  const drawRatio = clamp(1 - startRatio - 0.06, 0.18, 0.84);
  return {
    startRatio,
    drawRatio,
    charIndex,
    estimatedDurationMs,
  };
}

/**
 * Watches live streaming OpenAI Realtime `response.output_audio_transcript.delta` chunks
 * and fires queued visual marks mid-sentence the instant each mark's `cueWord` arrives.
 */
export class TranscriptCueWatcher {
  private readonly queue: TranscriptCueItem[] = [];
  private buffer = '';
  private searchCursor = 0;

  constructor(private readonly opts: TranscriptCueWatcherOptions = {}) {}

  enqueue(item: TranscriptCueItem): void {
    this.queue.push(item);
  }

  enqueueMany(items: readonly TranscriptCueItem[]): void {
    for (const item of items) this.queue.push(item);
  }

  pendingCount(): number {
    return this.queue.length;
  }

  feedDelta(delta: string): TranscriptCueItem[] {
    if (!delta) return [];
    this.buffer += normalizeForCue(delta);
    const fired: TranscriptCueItem[] = [];

    while (this.queue.length > 0) {
      const next = this.queue[0]!;
      const normCue = normalizeForCue(next.cueWord ?? '').trim();
      if (!normCue) {
        this.queue.shift();
        fired.push(next);
        next.onFire?.();
        this.opts.onTrigger?.(next);
        continue;
      }

      const slice = this.buffer.slice(this.searchCursor);
      const idx = slice.indexOf(normCue);
      if (idx === -1) break;

      this.searchCursor += idx + normCue.length;
      this.queue.shift();
      fired.push(next);
      next.onFire?.();
      this.opts.onTrigger?.(next);
    }

    return fired;
  }

  /** Fires any remaining queued cues (e.g. if live speech paraphrased slightly before audio ended). */
  flushRemaining(): TranscriptCueItem[] {
    const fired = this.queue.splice(0, this.queue.length);
    for (const item of fired) {
      item.onFire?.();
      this.opts.onTrigger?.(item);
    }
    return fired;
  }

  reset(): void {
    this.queue.length = 0;
    this.buffer = '';
    this.searchCursor = 0;
  }
}

function ensurePenStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(PEN_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = PEN_STYLE_ID;
  style.textContent = `
    .oc-sync-pen {
      transition: opacity 110ms ease;
      filter: drop-shadow(0 0 8px rgba(232, 89, 12, 0.75)) drop-shadow(0 2px 6px rgba(15, 23, 42, 0.35));
    }
  `;
  document.head.appendChild(style);
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function getViewportRect(): Rect {
  if (typeof window === 'undefined') return { x: 0, y: 0, width: 1280, height: 800 };
  const vv = window.visualViewport;
  return {
    x: 0,
    y: 0,
    width: Math.round(vv?.width ?? window.innerWidth ?? 1280),
    height: Math.round(vv?.height ?? window.innerHeight ?? 800),
  };
}

function domRectToRect(r: DOMRect): Rect {
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function pathLengthSafe(p: SVGPathElement, fallback = 240): number {
  try {
    const len = typeof p.getTotalLength === 'function' ? p.getTotalLength() : NaN;
    return Number.isFinite(len) && len > 0 ? len : fallback;
  } catch {
    return fallback;
  }
}

function pointAtLengthSafe(p: SVGPathElement, distance: number, fallbackPt: Pt): Pt {
  try {
    if (typeof p.getPointAtLength === 'function') {
      const pt = p.getPointAtLength(Math.max(0, distance));
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        return { x: pt.x, y: pt.y };
      }
    }
  } catch {
    // Fallback for jsdom / detached paths
  }
  return fallbackPt;
}

interface StrokeTrack {
  paths: SVGPathElement[];
  guidePath: SVGPathElement;
  length: number;
  fallbackPoints: Pt[];
}

interface PreparedDrawVisual {
  tracks: StrokeTrack[];
  totalLength: number;
  labelGroup?: SVGGElement;
  setProgress: (progress: number) => Pt | null;
  finalize: () => void;
}

function strokeTriple(d: string, inkColor: string, inkWidth: number): { shadow: SVGPathElement; casing: SVGPathElement; ink: SVGPathElement } {
  const common = {
    d,
    fill: 'none',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  };
  return {
    shadow: svgEl('path', {
      ...common,
      stroke: 'rgba(15, 23, 42, 0.22)',
      'stroke-width': inkWidth + LOOK.casingExtraPt + LOOK.shadowExtraPt,
    }),
    casing: svgEl('path', {
      ...common,
      stroke: '#FFFFFF',
      'stroke-width': inkWidth + LOOK.casingExtraPt,
    }),
    ink: svgEl('path', {
      ...common,
      stroke: inkColor,
      'stroke-width': inkWidth,
    }),
  };
}

function buildLabelPill(anchor: Rect, text: string, accentColor: string): SVGGElement {
  const clean = truncateLabel(text, LOOK.labelMaxChars);
  const vp = getViewportRect();
  const textW = estimateTextWidth(clean, LOOK.labelFontPt);
  const size = pillSize(textW);
  const placement = placeLabel(anchor, size, [], vp);

  const g = svgEl('g', { 'data-part': 'sync-label', opacity: '0' });
  const leader = svgEl('line', {
    x1: placement.leader.from.x,
    y1: placement.leader.from.y,
    x2: placement.leader.to.x,
    y2: placement.leader.to.y,
    stroke: accentColor,
    'stroke-width': 1.75,
    'stroke-dasharray': '3 3',
    opacity: 0.72,
  });
  const bg = svgEl('rect', {
    x: placement.rect.x,
    y: placement.rect.y,
    width: placement.rect.width,
    height: placement.rect.height,
    rx: 999,
    fill: accentColor,
    stroke: 'rgba(255, 255, 255, 0.94)',
    'stroke-width': 1.5,
  });
  const txt = svgEl('text', {
    x: placement.rect.x + placement.rect.width / 2,
    y: placement.rect.y + placement.rect.height / 2 + 1,
    fill: '#FFFFFF',
    'font-size': LOOK.labelFontPt,
    'font-weight': 600,
    'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    'text-anchor': 'middle',
    'dominant-baseline': 'middle',
  });
  txt.textContent = clean;
  g.append(leader, bg, txt);
  return g;
}

function sampleFallbackPoint(points: Pt[], ratio: number): Pt {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0]!;
  const scaled = clamp(ratio, 0, 1) * (points.length - 1);
  const idx = Math.floor(scaled);
  const nextIdx = Math.min(points.length - 1, idx + 1);
  const frac = scaled - idx;
  const a = points[idx]!;
  const b = points[nextIdx]!;
  return { x: a.x + (b.x - a.x) * frac, y: a.y + (b.y - a.y) * frac };
}

function makeVisualController(tracks: StrokeTrack[], labelGroup?: SVGGElement): PreparedDrawVisual {
  const totalLength = tracks.reduce((sum, t) => sum + t.length, 0) || 1;
  for (const track of tracks) {
    for (const p of track.paths) {
      p.setAttribute('stroke-dasharray', String(track.length));
      p.setAttribute('stroke-dashoffset', String(track.length));
    }
  }
  if (labelGroup) labelGroup.setAttribute('opacity', '0');

  const setProgress = (rawProgress: number): Pt | null => {
    const progress = clamp(rawProgress, 0, 1);
    let remaining = totalLength * progress;
    let penPt: Pt | null = null;

    for (const track of tracks) {
      const drawn = clamp(remaining, 0, track.length);
      remaining = Math.max(0, remaining - track.length);
      const offset = Math.max(0, track.length - drawn);
      for (const p of track.paths) {
        p.setAttribute('stroke-dashoffset', String(offset));
      }
      if (drawn > 0 || penPt === null) {
        const localRatio = track.length > 0 ? drawn / track.length : 1;
        penPt = pointAtLengthSafe(track.guidePath, drawn, sampleFallbackPoint(track.fallbackPoints, localRatio));
      }
    }

    if (labelGroup) {
      const labelAlpha = progress > 0.75 ? clamp((progress - 0.75) / 0.25, 0, 1) : 0;
      labelGroup.setAttribute('opacity', String(labelAlpha));
    }
    return penPt;
  };

  const finalize = () => {
    for (const track of tracks) {
      for (const p of track.paths) {
        p.removeAttribute('stroke-dasharray');
        p.removeAttribute('stroke-dashoffset');
      }
    }
    if (labelGroup) labelGroup.setAttribute('opacity', '1');
  };

  return { tracks, totalLength, labelGroup, setProgress, finalize };
}

/**
 * Synchronizes spoken explanation beats with hand-drawn SVG ink strokes + moving glowing pen cursor
 * and progressive Whiteboard SketchBoard reveals, with lookahead audio prefetch and instant barge-in stop.
 */
export class VoiceDrawChoreographer {
  private readonly container: HTMLElement | null;
  private readonly resolveTarget: (query: string) => Element | null;
  private readonly speakEndpoint: string | null;
  private readonly fetchImpl: typeof fetch | null;
  private readonly defaultLang: string;
  private readonly fallbackTimeScale: number;

  private svg: SVGSVGElement | null = null;
  private marksLayer: SVGGElement | null = null;
  private penGroup: SVGGElement | null = null;
  private penCore: SVGCircleElement | null = null;
  private activeAbort: AbortController | null = null;
  private activeAudio: HTMLAudioElement | null = null;
  private activeRaf: number | null = null;
  private synthActive = false;
  private playing = false;
  private destroyed = false;
  private markSeq = 0;
  private sketchBlockId: string | undefined;
  private lastPenPos: Pt | null = null;

  constructor(private readonly opts: VoiceDrawChoreographerOptions = {}) {
    this.container = opts.container ?? (typeof document !== 'undefined' ? document.body : null);
    this.resolveTarget = opts.resolveTarget ?? resolveTargetElement;
    this.speakEndpoint = opts.speakEndpoint === undefined ? '/api/voice/speak' : opts.speakEndpoint;
    this.fetchImpl = opts.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    this.defaultLang = opts.lang ?? (typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US');
    this.fallbackTimeScale = clamp(opts.fallbackTimeScale ?? 1, 0.01, 2);
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getLastPenPosition(): Pt | null {
    return this.lastPenPos ? { ...this.lastPenPos } : null;
  }

  getActiveMarkCount(): number {
    return this.marksLayer ? this.marksLayer.childElementCount : 0;
  }

  private ensureStage(): { svg: SVGSVGElement; marksLayer: SVGGElement; penGroup: SVGGElement } | null {
    if (this.destroyed || typeof document === 'undefined' || !this.container) return null;
    ensurePenStyles();

    if (!this.svg) {
      const vp = getViewportRect();
      const svg = svgEl('svg', {
        'data-openclicky-ui': 'voice-draw-sync',
        'aria-hidden': 'true',
        viewBox: `0 0 ${vp.width} ${vp.height}`,
        width: vp.width,
        height: vp.height,
      });
      Object.assign(svg.style, {
        position: 'fixed',
        inset: '0',
        width: '100vw',
        height: '100dvh',
        pointerEvents: 'none',
        zIndex: '9989',
        overflow: 'visible',
      });

      const marksLayer = svgEl('g', { 'data-layer': 'sync-marks' });
      const penGroup = svgEl('g', { class: 'oc-sync-pen', opacity: '0', 'data-part': 'pen-cursor' });
      const halo = svgEl('circle', {
        cx: 0,
        cy: 0,
        r: 13,
        fill: 'rgba(232, 89, 12, 0.24)',
      });
      const ring = svgEl('circle', {
        cx: 0,
        cy: 0,
        r: 6.5,
        fill: '#FFFFFF',
        stroke: '#E8590C',
        'stroke-width': 2.2,
      });
      const core = svgEl('circle', {
        cx: 0,
        cy: 0,
        r: 3.2,
        fill: '#E8590C',
      });
      // Stylized nib silhouette trailing slightly up-right so it reads clearly as a live ink pen
      const nib = svgEl('path', {
        d: 'M 2 -2 L 15 -18 L 19 -14 L 6 2 Z',
        fill: '#1C1917',
        stroke: '#FFFFFF',
        'stroke-width': 1.2,
        'stroke-linejoin': 'round',
      });
      penGroup.append(halo, nib, ring, core);
      svg.append(marksLayer, penGroup);
      this.container.appendChild(svg);

      this.svg = svg;
      this.marksLayer = marksLayer;
      this.penGroup = penGroup;
      this.penCore = core;
    } else {
      const vp = getViewportRect();
      this.svg.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`);
      this.svg.setAttribute('width', String(vp.width));
      this.svg.setAttribute('height', String(vp.height));
    }

    return { svg: this.svg, marksLayer: this.marksLayer!, penGroup: this.penGroup! };
  }

  private movePen(pt: Pt | null, accentColor: string = INK.tutor): void {
    if (!this.penGroup) return;
    if (!pt) {
      this.penGroup.setAttribute('opacity', '0');
      return;
    }
    this.lastPenPos = pt;
    this.penGroup.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
    this.penGroup.setAttribute('opacity', '1');
    if (this.penCore) this.penCore.setAttribute('fill', accentColor);
  }

  private hidePen(): void {
    if (this.penGroup) {
      this.penGroup.setAttribute('opacity', '0');
    }
  }

  /**
   * Immediately renders a single draw action (used by TranscriptCueWatcher for live Realtime sync
   * or direct preview) with optional duration-locked animation.
   */
  async executeDrawAction(
    action: ChoreographedDrawAction,
    opts: { durationMs?: number; title?: string; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    if (this.destroyed || opts.signal?.aborted) return false;

    if (action.kind === 'clear') {
      this.clearMarksOnly();
      this.opts.overlay?.clear();
      return true;
    }

    if (action.kind === 'sketch_beat') {
      return this.applySketchBeat(action, opts.title);
    }

    if (action.kind === 'spotlight') {
      if (this.opts.overlay) {
        const res = await this.opts.overlay.focus(
          { target: action.target, label: action.label, color: action.color ?? 'ember', style: 'card' },
          { preserveExisting: true, maxMarks: 6 },
        );
        return res.ok;
      }
    }

    const visual = this.prepareSvgDraw(action);
    if (!visual) return false;

    const accentHex = COLOR_HEX[('color' in action && action.color) || 'ember'];
    const durationMs = Math.max(0, (opts.durationMs ?? 550) * this.fallbackTimeScale);
    if (durationMs <= 16 || typeof requestAnimationFrame === 'undefined') {
      const pt = visual.setProgress(1);
      visual.finalize();
      if (pt) this.lastPenPos = pt;
      this.hidePen();
      return true;
    }

    await new Promise<void>((resolve) => {
      const t0 = performance.now();
      const step = () => {
        if (this.destroyed || opts.signal?.aborted) {
          this.hidePen();
          resolve();
          return;
        }
        const elapsed = performance.now() - t0;
        const raw = clamp(elapsed / durationMs, 0, 1);
        const eased = easeOutDraw(raw);
        const pt = visual.setProgress(eased);
        this.movePen(pt, accentHex);
        if (raw >= 1) {
          visual.finalize();
          this.hidePen();
          resolve();
          return;
        }
        this.activeRaf = requestAnimationFrame(step);
      };
      this.activeRaf = requestAnimationFrame(step);
    });
    return true;
  }

  private applySketchBeat(
    action: Extract<ChoreographedDrawAction, { kind: 'sketch_beat' }>,
    boardTitle?: string,
  ): boolean {
    const wb = this.opts.whiteboard;
    if (!wb) return false;

    const beatId = `sync_beat_${++this.markSeq}`;
    const beatSpec = {
      id: beatId,
      title: action.title,
      caption: action.subtitle,
      icon: action.icon ?? 'spark',
      badge: action.badge,
      accent: action.accent ?? 'coral',
    };

    if (!this.sketchBlockId) {
      this.sketchBlockId = wb.drawSketchBoard(
        {
          title: boardTitle || action.title || 'Live Explanation',
          layout: 'story',
          beats: [beatSpec],
        },
        { startProgressive: true },
      );
      return true;
    }

    void wb.apply(
      {
        kind: 'sketch',
        command: {
          op: 'addBeat',
          beat: beatSpec,
        },
      },
      this.sketchBlockId,
    );
    return true;
  }

  private prepareSvgDraw(action: ChoreographedDrawAction): PreparedDrawVisual | null {
    const stage = this.ensureStage();
    if (!stage) return null;

    if (action.kind === 'clear' || action.kind === 'sketch_beat') return null;

    const color = COLOR_HEX[action.color ?? 'ember'];
    const markId = `vds_${action.kind}_${++this.markSeq}`;
    const group = svgEl('g', { 'data-sync-mark-id': markId, 'data-sync-mark-kind': action.kind });

    if (action.kind === 'arrow') {
      const fromEl = this.resolveTarget(action.from);
      const toEl = this.resolveTarget(action.to);
      if (!fromEl || !toEl) return null;

      const fromRect = domRectToRect(fromEl.getBoundingClientRect());
      const toRect = domRectToRect(toEl.getBoundingClientRect());
      const fromCenter = center(fromRect);
      const toCenter = center(toRect);

      const fromEdge = {
        x: clamp(toCenter.x, fromRect.x - 4, fromRect.x + fromRect.width + 4),
        y: clamp(toCenter.y, fromRect.y - 4, fromRect.y + fromRect.height + 4),
      };
      const toEdge = {
        x: clamp(fromCenter.x, toRect.x - 4, toRect.x + toRect.width + 4),
        y: clamp(fromCenter.y, toRect.y - 4, toRect.y + toRect.height + 4),
      };
      const geom = arrowGeometry(fromEdge, toEdge);
      if (geom.kind !== 'arrow') return null;

      const shaft = strokeTriple(geom.shaft, color, LOOK.strongStrokePt);
      const h1 = strokeTriple(geom.heads[0], color, LOOK.strongStrokePt);
      const h2 = strokeTriple(geom.heads[1], color, LOOK.strongStrokePt);
      group.append(
        shaft.shadow,
        h1.shadow,
        h2.shadow,
        shaft.casing,
        h1.casing,
        h2.casing,
        shaft.ink,
        h1.ink,
        h2.ink,
      );

      const midPt = quadPoint(geom.start, geom.control, geom.end, 0.5);
      const labelG = action.label
        ? buildLabelPill({ x: midPt.x - 10, y: midPt.y - 10, width: 20, height: 20 }, action.label, color)
        : undefined;
      if (labelG) group.appendChild(labelG);

      stage.marksLayer.appendChild(group);

      const shaftPts: Pt[] = [];
      for (let i = 0; i <= 12; i++) {
        shaftPts.push(quadPoint(geom.start, geom.control, geom.end, i / 12));
      }

      return makeVisualController(
        [
          {
            paths: [shaft.shadow, shaft.casing, shaft.ink],
            guidePath: shaft.ink,
            length: pathLengthSafe(shaft.ink, geom.length),
            fallbackPoints: shaftPts,
          },
          {
            paths: [h1.shadow, h1.casing, h1.ink],
            guidePath: h1.ink,
            length: pathLengthSafe(h1.ink, LOOK.arrowHeadPt),
            fallbackPoints: [geom.end, geom.headTips[0]],
          },
          {
            paths: [h2.shadow, h2.casing, h2.ink],
            guidePath: h2.ink,
            length: pathLengthSafe(h2.ink, LOOK.arrowHeadPt),
            fallbackPoints: [geom.end, geom.headTips[1]],
          },
        ],
        labelG,
      );
    }

    const targetEl = this.resolveTarget(action.target);
    if (!targetEl) return null;
    const rect = domRectToRect(targetEl.getBoundingClientRect());

    if (action.kind === 'underline') {
      const lines = getTextLineRects(targetEl);
      const activeLines = lines.length > 0 ? lines : [rect];
      const tracks: StrokeTrack[] = [];
      for (const line of activeLines) {
        const y = line.y + line.height + 3;
        const x1 = line.x;
        const x2 = line.x + Math.max(16, line.width);
        const mx = (x1 + x2) / 2;
        const d = `M ${x1.toFixed(1)} ${y.toFixed(1)} Q ${mx.toFixed(1)} ${(y + 2.2).toFixed(1)} ${x2.toFixed(1)} ${(y - 0.5).toFixed(1)}`;
        const triple = strokeTriple(d, color, 3.2);
        group.append(triple.shadow, triple.casing, triple.ink);
        tracks.push({
          paths: [triple.shadow, triple.casing, triple.ink],
          guidePath: triple.ink,
          length: pathLengthSafe(triple.ink, Math.max(24, line.width)),
          fallbackPoints: [{ x: x1, y }, { x: mx, y: y + 2 }, { x: x2, y }],
        });
      }
      const labelG = action.label ? buildLabelPill(rect, action.label, color) : undefined;
      if (labelG) group.appendChild(labelG);
      stage.marksLayer.appendChild(group);
      return makeVisualController(tracks, labelG);
    }

    if (action.kind === 'callout') {
      const pinX = rect.x + rect.width * 0.5;
      const pinY = rect.y;
      const d = `M ${pinX.toFixed(1)} ${(pinY - 18).toFixed(1)} Q ${(pinX + 4).toFixed(1)} ${(pinY - 9).toFixed(1)} ${pinX.toFixed(1)} ${pinY.toFixed(1)}`;
      const triple = strokeTriple(d, color, 3);
      const dot = svgEl('circle', { cx: pinX, cy: pinY, r: 5, fill: color, stroke: '#FFFFFF', 'stroke-width': 1.8 });
      group.append(triple.shadow, triple.casing, triple.ink, dot);
      const labelG = action.label ? buildLabelPill(rect, action.label, color) : undefined;
      if (labelG) group.appendChild(labelG);
      stage.marksLayer.appendChild(group);
      return makeVisualController(
        [
          {
            paths: [triple.shadow, triple.casing, triple.ink],
            guidePath: triple.ink,
            length: pathLengthSafe(triple.ink, 24),
            fallbackPoints: [{ x: pinX, y: pinY - 18 }, { x: pinX, y: pinY }],
          },
        ],
        labelG,
      );
    }

    // Default: 'circle' (or fallback for 'spotlight' when no overlay is attached)
    const ring = ellipseRing(rect, `${markId}:${action.target}`);
    const d = smoothPath(ring.points);
    const triple = strokeTriple(d, color, LOOK.strongStrokePt);
    group.append(triple.shadow, triple.casing, triple.ink);
    const bounds = boundsOf(ring.points);
    const labelG = action.label ? buildLabelPill(bounds, action.label, color) : undefined;
    if (labelG) group.appendChild(labelG);
    stage.marksLayer.appendChild(group);

    return makeVisualController(
      [
        {
          paths: [triple.shadow, triple.casing, triple.ink],
          guidePath: triple.ink,
          length: pathLengthSafe(triple.ink, ring.perimeter),
          fallbackPoints: ring.points,
        },
      ],
      labelG,
    );
  }

  private async prefetchAudioClip(
    say: string,
    lang: string,
    signal: AbortSignal,
  ): Promise<PrefetchedAudioClip | null> {
    if (!this.speakEndpoint || !this.fetchImpl || signal.aborted) return null;
    try {
      const res = await this.fetchImpl(this.speakEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: say, lang: lang.slice(0, 2) || 'en', mode: 'token' }),
        signal,
      });
      if (!res.ok || signal.aborted) return null;
      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const data = (await res.json()) as { url?: unknown } | null;
        if (typeof data?.url === 'string' && data.url) {
          return { url: data.url };
        }
        return null;
      }
      if (contentType.includes('audio')) {
        const blob = await res.blob();
        if (signal.aborted) return null;
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const objectUrl = URL.createObjectURL(blob);
          return {
            url: objectUrl,
            revoke: () => {
              try {
                URL.revokeObjectURL(objectUrl);
              } catch {
                // ignore
              }
            },
          };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private createAudioElement(): HTMLAudioElement | null {
    if (this.opts.createAudio) return this.opts.createAudio();
    if (typeof document === 'undefined' || typeof HTMLAudioElement === 'undefined') return null;
    const audio = document.createElement('audio');
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.preload = 'auto';
    return audio;
  }

  private playBeatWithAudioClip(
    clip: PrefetchedAudioClip,
    cue: CueOffsetResult,
    visual: PreparedDrawVisual | null,
    accentHex: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const audio = this.createAudioElement();
    if (!audio || signal.aborted) return Promise.resolve(false);

    this.activeAudio = audio;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let started = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (played: boolean, aborted = false) => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) clearTimeout(fallbackTimer);
        if (this.activeRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.activeRaf);
          this.activeRaf = null;
        }
        signal.removeEventListener('abort', onAbort);
        audio.onplaying = audio.onended = audio.onerror = null;
        if (aborted) {
          try {
            audio.pause();
          } catch {
            // ignore
          }
          this.hidePen();
        } else if (played && visual) {
          visual.setProgress(1);
          visual.finalize();
          this.hidePen();
        }
        if (this.activeAudio === audio) this.activeAudio = null;
        resolve(played);
      };

      const onAbort = () => finish(false, true);
      signal.addEventListener('abort', onAbort, { once: true });

      const tick = () => {
        if (settled || signal.aborted) return;
        const durSec =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : cue.estimatedDurationMs / 1000;
        const curSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        const startSec = durSec * cue.startRatio;
        const drawSec = Math.max(0.28, durSec * cue.drawRatio);

        if (visual) {
          if (curSec >= startSec) {
            const raw = clamp((curSec - startSec) / drawSec, 0, 1);
            const pt = visual.setProgress(easeOutDraw(raw));
            this.movePen(pt, accentHex);
          } else {
            const pt = visual.setProgress(0);
            if (pt) this.movePen(pt, accentHex);
          }
        }
        if (typeof requestAnimationFrame === 'function') {
          this.activeRaf = requestAnimationFrame(tick);
        }
      };

      audio.onplaying = () => {
        if (settled || started) return;
        started = true;
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        tick();
      };
      audio.onended = () => finish(true, false);
      audio.onerror = () => finish(false, false);

      fallbackTimer = setTimeout(() => {
        if (!started) finish(false, false);
      }, 4500);

      audio.src = clip.url;
      try {
        const playRes = audio.play();
        if (playRes && typeof playRes.then === 'function') {
          void playRes.then(
            () => {
              if (!started && !settled) {
                started = true;
                if (fallbackTimer !== null) {
                  clearTimeout(fallbackTimer);
                  fallbackTimer = null;
                }
                tick();
              }
            },
            () => finish(false, false),
          );
        }
      } catch {
        finish(false, false);
      }
    });
  }

  private playBeatWithSpeechSynthesis(
    say: string,
    lang: string,
    cue: CueOffsetResult,
    visual: PreparedDrawVisual | null,
    accentHex: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (
      signal.aborted ||
      typeof window === 'undefined' ||
      !window.speechSynthesis ||
      !window.SpeechSynthesisUtterance
    ) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      const synth = window.speechSynthesis;
      const utterance = new window.SpeechSynthesisUtterance(say);
      utterance.lang = lang;

      let settled = false;
      let started = false;
      let drawStartedAt: number | null = null;
      let cueTimer: ReturnType<typeof setTimeout> | null = null;
      let startGuard: ReturnType<typeof setTimeout> | null = null;
      const drawDurationMs = Math.max(320, cue.estimatedDurationMs * cue.drawRatio) * this.fallbackTimeScale;

      const triggerDraw = () => {
        if (drawStartedAt !== null || settled || signal.aborted) return;
        drawStartedAt = performance.now();
      };

      const finish = (played: boolean, aborted = false) => {
        if (settled) return;
        settled = true;
        if (cueTimer !== null) clearTimeout(cueTimer);
        if (startGuard !== null) clearTimeout(startGuard);
        if (this.activeRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.activeRaf);
          this.activeRaf = null;
        }
        signal.removeEventListener('abort', onAbort);
        utterance.onstart = utterance.onend = utterance.onerror = utterance.onboundary = null;
        this.synthActive = false;
        if (aborted) {
          try {
            synth.cancel();
          } catch {
            // ignore
          }
          this.hidePen();
        } else if (played && visual) {
          visual.setProgress(1);
          visual.finalize();
          this.hidePen();
        }
        resolve(played);
      };

      const onAbort = () => finish(false, true);
      signal.addEventListener('abort', onAbort, { once: true });

      const tick = () => {
        if (settled || signal.aborted) return;
        if (visual && drawStartedAt !== null) {
          const raw = clamp((performance.now() - drawStartedAt) / drawDurationMs, 0, 1);
          const pt = visual.setProgress(easeOutDraw(raw));
          this.movePen(pt, accentHex);
        }
        if (typeof requestAnimationFrame === 'function') {
          this.activeRaf = requestAnimationFrame(tick);
        }
      };

      utterance.onstart = () => {
        if (settled) return;
        started = true;
        if (startGuard !== null) {
          clearTimeout(startGuard);
          startGuard = null;
        }
        // Fallback cue trigger in case the OS voice doesn't emit onboundary events
        const fallbackDelay = Math.round(cue.estimatedDurationMs * cue.startRatio * this.fallbackTimeScale);
        cueTimer = setTimeout(triggerDraw, fallbackDelay);
        tick();
      };

      utterance.onboundary = (ev: SpeechSynthesisEvent) => {
        if (settled || signal.aborted) return;
        if (cue.charIndex <= 0 || ev.charIndex >= cue.charIndex) {
          triggerDraw();
        }
      };

      utterance.onend = () => finish(true, false);
      utterance.onerror = () => finish(false, false);

      // If browser blocks or has no speech voices, fall back quickly to deterministic timed drawing
      startGuard = setTimeout(() => {
        if (!started) {
          try {
            synth.cancel();
          } catch {
            // ignore
          }
          finish(false, false);
        }
      }, 650);

      try {
        this.synthActive = true;
        synth.speak(utterance);
      } catch {
        this.synthActive = false;
        finish(false, false);
      }
    });
  }

  private playBeatTimedFallback(
    cue: CueOffsetResult,
    visual: PreparedDrawVisual | null,
    accentHex: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const totalMs = Math.max(80, cue.estimatedDurationMs * this.fallbackTimeScale);
    const startMs = totalMs * cue.startRatio;
    const drawMs = Math.max(60, totalMs * cue.drawRatio);

    if (typeof requestAnimationFrame === 'undefined') {
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          if (!signal.aborted && visual) {
            const pt = visual.setProgress(1);
            visual.finalize();
            if (pt) this.lastPenPos = pt;
          }
          this.hidePen();
          resolve();
        }, Math.min(totalMs, 40));
        const onAbort = () => {
          clearTimeout(timer);
          this.hidePen();
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    return new Promise<void>((resolve) => {
      const t0 = performance.now();
      let done = false;
      const finish = (aborted: boolean) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        if (this.activeRaf !== null) {
          cancelAnimationFrame(this.activeRaf);
          this.activeRaf = null;
        }
        if (!aborted && visual) {
          const pt = visual.setProgress(1);
          visual.finalize();
          if (pt) this.lastPenPos = pt;
        }
        this.hidePen();
        resolve();
      };
      const onAbort = () => finish(true);
      signal.addEventListener('abort', onAbort, { once: true });

      const step = () => {
        if (done || signal.aborted) return;
        const elapsed = performance.now() - t0;
        if (visual) {
          if (elapsed >= startMs) {
            const raw = clamp((elapsed - startMs) / drawMs, 0, 1);
            const pt = visual.setProgress(easeOutDraw(raw));
            this.movePen(pt, accentHex);
          } else {
            const pt = visual.setProgress(0);
            if (pt) this.movePen(pt, accentHex);
          }
        }
        if (elapsed >= totalMs) {
          finish(false);
          return;
        }
        this.activeRaf = requestAnimationFrame(step);
      };
      this.activeRaf = requestAnimationFrame(step);
    });
  }

  /**
   * Plays an ordered sequence of choreographed speak+draw beats.
   * Prefetches beat `i+1` audio in parallel while beat `i` plays for zero-gap transitions.
   */
  async play(
    beats: readonly ChoreographedBeat[],
    playOpts: ChoreographerPlayOptions = {},
  ): Promise<ChoreographerPlayResult> {
    if (this.destroyed || beats.length === 0) {
      return { completed: true, aborted: false, spoken: false, spokenBeats: 0, beatsCompleted: 0, totalBeats: beats.length };
    }

    // Cancel any previous in-flight choreography cleanly
    this.stop();

    if (playOpts.clearFirst) {
      this.clearMarksOnly();
      this.opts.overlay?.clear();
      this.sketchBlockId = undefined;
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const externalSignal = playOpts.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
        return { completed: false, aborted: true, spoken: false, spokenBeats: 0, beatsCompleted: 0, totalBeats: beats.length };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const signal = controller.signal;
    const lang = playOpts.lang ?? this.defaultLang;
    const preferSynth = playOpts.preferSpeechSynthesis ?? this.opts.preferSpeechSynthesis ?? false;
    const useServerAudio = !preferSynth && Boolean(this.speakEndpoint && this.fetchImpl);

    const prefetched = new Map<number, Promise<PrefetchedAudioClip | null>>();
    const revoked: Array<() => void> = [];
    const queuePrefetch = (idx: number) => {
      if (!useServerAudio || idx >= beats.length || prefetched.has(idx)) return;
      const b = beats[idx]!;
      const p = this.prefetchAudioClip(b.say, lang, signal).then((clip) => {
        if (clip?.revoke) revoked.push(clip.revoke);
        return clip;
      });
      prefetched.set(idx, p);
    };

    this.playing = true;
    this.opts.onEchoGuardChange?.(true);

    let beatsCompleted = 0;
    let spokenBeats = 0;

    try {
      // Kick off beat 0 prefetch immediately
      queuePrefetch(0);

      for (let i = 0; i < beats.length; i++) {
        if (signal.aborted || this.destroyed) break;
        const beat = beats[i]!;
        const cue = computeCueOffset(beat.say, beat.cueWord);
        const accentHex = COLOR_HEX[('color' in beat.draw && beat.draw.color) || 'ember'];

        // Lookahead prefetch beat i+1 right as beat i begins (zero inter-beat gap!)
        queuePrefetch(i + 1);

        this.opts.onBeatStart?.(i, beat);
        if (beat.say.trim()) {
          this.opts.onCaption?.(beat.say.trim());
        }

        let visual: PreparedDrawVisual | null = null;
        if (beat.draw.kind === 'clear') {
          this.clearMarksOnly();
          this.opts.overlay?.clear();
        } else if (beat.draw.kind === 'sketch_beat') {
          this.applySketchBeat(beat.draw, playOpts.title);
        } else if (beat.draw.kind === 'spotlight' && this.opts.overlay) {
          void this.opts.overlay.focus(
            { target: beat.draw.target, label: beat.draw.label, color: beat.draw.color ?? 'ember', style: 'card' },
            { preserveExisting: true, maxMarks: 6 },
          );
        } else {
          visual = this.prepareSvgDraw(beat.draw);
        }

        let played = false;
        if (useServerAudio) {
          const clip = await prefetched.get(i);
          if (signal.aborted) break;
          if (clip) {
            played = await this.playBeatWithAudioClip(clip, cue, visual, accentHex, signal);
          }
        }

        if (!played && !signal.aborted) {
          played = await this.playBeatWithSpeechSynthesis(beat.say, lang, cue, visual, accentHex, signal);
        }

        if (played) {
          spokenBeats += 1;
        } else if (!signal.aborted) {
          await this.playBeatTimedFallback(cue, visual, accentHex, signal);
        }

        if (signal.aborted) break;
        beatsCompleted += 1;
        this.opts.onBeatEnd?.(i, beat);
      }

      return {
        completed: !signal.aborted && beatsCompleted === beats.length,
        aborted: signal.aborted,
        spoken: spokenBeats > 0,
        spokenBeats,
        beatsCompleted,
        totalBeats: beats.length,
        sketchBlockId: this.sketchBlockId,
      };
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      for (const fn of revoked) fn();
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
      this.hidePen();
      this.playing = false;
      this.opts.onEchoGuardChange?.(false);
    }
  }

  /**
   * Instant barge-in cancellation (<50 ms): stops audio + speechSynthesis + rAF and freezes
   * the glowing pen cursor while keeping already-drawn ink marks visible on the page.
   */
  stop(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
      } catch {
        // ignore
      }
      this.activeAudio = null;
    }
    if (this.activeRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.activeRaf);
      this.activeRaf = null;
    }
    if (this.synthActive && typeof window !== 'undefined' && window.speechSynthesis) {
      this.synthActive = false;
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.hidePen();
    this.playing = false;
  }

  private clearMarksOnly(): void {
    if (this.marksLayer) {
      this.marksLayer.replaceChildren();
    }
    this.hidePen();
  }

  /** Stops playback AND clears all drawn choreographer marks (and overlay if bound). */
  clear(): void {
    this.stop();
    this.clearMarksOnly();
    this.sketchBlockId = undefined;
    this.opts.overlay?.clear();
  }

  destroy(): void {
    this.clear();
    this.destroyed = true;
    this.svg?.remove();
    this.svg = null;
    this.marksLayer = null;
    this.penGroup = null;
    this.penCore = null;
  }
}
