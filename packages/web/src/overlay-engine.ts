// OpenClicky DOM-native Spotlight + hand-drawn SVG overlay for Web & iOS PWA.
// Combines:
// 1. Crisp DOM-native element spotlights (hover-like colored tint, rounded frames, numbered badges 1/2/3,
//    multi-item distinct colors) that hug exact DOM rects with zero overflow or React reconciliation conflicts.
// 2. Pure hand-drawn SVG geometry (Ember #E8590C tight circles on compact targets, curved arrows,
//    marker highlight bands, gliding pointer) from src/overlay/geometry.ts.

import {
  INK,
  LOOK,
  TIMING,
  arrowGeometry,
  boundsOf,
  center,
  clamp,
  dist,
  easeInOut,
  easeOutDraw,
  ellipseRing,
  estimateTextWidth,
  highlightBands,
  linear,
  pillSize,
  placeLabel,
  pointerEntry,
  pointerGlideControl,
  pointerGlideMs,
  pulseScale,
  quadPoint,
  smoothPath,
  truncateLabel,
} from '@leclicky/core/overlay/geometry';
import { MAX_MARKS, marksFromOlderTurns, planEviction } from '@leclicky/core/overlay/policy';
import { cancelTweens, finishDrawing, tween } from '@leclicky/core/overlay/tween';
import type { GlobalPoint as Pt, GlobalRect as Rect } from '@leclicky/core/contracts';
import { getTextLineRects, resolveTextRangeRects, resolveTargetElement } from './dom-snapshot.js';
import {
  FOCUS_BLOCK_SELECTOR,
  hasBlockClass,
  FOCUS_INTERACTIVE_SELECTOR,
  chooseSnapIndex,
  isTooBigToFrame,
  meaningfulWords,
  mergeFocusItems,
  pickRowInside,
  type SnapNode,
} from './focus-policy.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FOCUS_STYLE_ID = 'openclicky-web-focus-styles';

export type WebMarkKind = 'circle' | 'arrow' | 'highlight' | 'pointer' | 'focus' | 'underline' | 'callout';
export type FocusColor = 'ember' | 'teal' | 'blue' | 'amber' | 'violet';
export type FocusStyle = 'card' | 'box' | 'tint' | 'circle';

export interface FocusItemSpec {
  target: string;
  label?: string;
  number?: number;
  color?: FocusColor;
  style?: FocusStyle;
  /** Use card scope only when the entire card is requested. */
  scope?: 'target' | 'card';
  textMatch?: string;
  occurrenceIndex?: number;
}

export interface ActiveMarkInfo {
  id: string;
  kind: WebMarkKind;
  target: string;
  fromTarget?: string;
  label?: string;
  color?: FocusColor;
  number?: number;
  rect: Rect;
}

export interface MarkDrawOptions {
  /** Skip auto-scroll if the caller already scrolled. */
  skipScroll?: boolean;
  /** Override max marks before eviction (default 3). */
  maxMarks?: number;
  /** Keep marks from earlier in this turn without clearing older epochs. */
  preserveExisting?: boolean;
  textMatch?: string;
  occurrenceIndex?: number;
}

interface PaletteSpec {
  accent: string;
  tint: string;
  tintStrong: string;
  glow: string;
  badgeText: string;
}

const FOCUS_PALETTES: Record<FocusColor, PaletteSpec> = {
  ember: {
    accent: '#E8590C',
    tint: 'rgba(232, 89, 12, 0.10)',
    tintStrong: 'rgba(232, 89, 12, 0.16)',
    glow: 'rgba(232, 89, 12, 0.22)',
    badgeText: '#FFFFFF',
  },
  teal: {
    accent: '#0F766E',
    tint: 'rgba(15, 118, 110, 0.10)',
    tintStrong: 'rgba(15, 118, 110, 0.16)',
    glow: 'rgba(15, 118, 110, 0.22)',
    badgeText: '#FFFFFF',
  },
  blue: {
    accent: '#2563EB',
    tint: 'rgba(37, 99, 235, 0.10)',
    tintStrong: 'rgba(37, 99, 235, 0.16)',
    glow: 'rgba(37, 99, 235, 0.22)',
    badgeText: '#FFFFFF',
  },
  amber: {
    accent: '#D97706',
    tint: 'rgba(217, 119, 6, 0.12)',
    tintStrong: 'rgba(217, 119, 6, 0.18)',
    glow: 'rgba(217, 119, 6, 0.22)',
    badgeText: '#FFFFFF',
  },
  violet: {
    accent: '#7C3AED',
    tint: 'rgba(124, 58, 237, 0.10)',
    tintStrong: 'rgba(124, 58, 237, 0.16)',
    glow: 'rgba(124, 58, 237, 0.22)',
    badgeText: '#FFFFFF',
  },
};

export const FOCUS_COLOR_CYCLE: FocusColor[] = ['ember', 'teal', 'blue', 'amber', 'violet'];

interface LiveMark {
  id: string;
  kind: WebMarkKind;
  seed: string;
  target: string;
  fromTarget?: string;
  targetEl: Element;
  fromEl?: Element;
  textMatch?: string;
  occurrenceIndex?: number;
  label?: string;
  color?: FocusColor;
  focusStyle?: FocusStyle;
  badgeNumber?: number;
  group: SVGGElement;
  domBox?: HTMLDivElement;
  bounds: Rect;
  animatedDone: boolean;
  epoch: number;
}

function ensureFocusStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(FOCUS_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = FOCUS_STYLE_ID;
  style.textContent = `
    .oc-focus-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 9987;
      overflow: hidden;
      transition: opacity ${TIMING.dimMs}ms ease;
    }
    .oc-focus-box {
      position: fixed;
      box-sizing: border-box;
      pointer-events: none;
      border-radius: 14px;
      border: 2.5px solid var(--oc-accent, #E8590C);
      background: var(--oc-tint, rgba(232, 89, 12, 0.10));
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.85) inset, 0 8px 24px var(--oc-glow, rgba(232, 89, 12, 0.20));
      animation: ocFocusPop 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
      transition: opacity 200ms ease, transform 180ms ease;
    }
    .oc-focus-box[data-style="box"] {
      border-width: 2.5px;
      background: rgba(255, 255, 255, 0.04);
      box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.92), 0 6px 18px var(--oc-glow, rgba(232, 89, 12, 0.18));
    }
    .oc-focus-box[data-style="tint"] {
      border-width: 1.5px;
      background: var(--oc-tint-strong, rgba(232, 89, 12, 0.16));
      box-shadow: 0 4px 16px var(--oc-glow, rgba(232, 89, 12, 0.16));
    }
    @keyframes ocFocusPop {
      from { opacity: 0; transform: scale(0.975); }
      to { opacity: 1; transform: scale(1); }
    }
    .oc-living-cursor {
      position: fixed;
      top: 0;
      left: 0;
      z-index: 9992;
      pointer-events: none;
      display: inline-flex;
      align-items: flex-start;
      gap: 4px;
      opacity: 0;
      transform: translate3d(-120px, -120px, 0) scale(0.92);
      transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
      will-change: transform, opacity;
      filter: drop-shadow(0 4px 12px rgba(15, 23, 42, 0.28));
    }
    .oc-living-cursor.is-visible {
      opacity: 1;
    }
    .oc-living-cursor.is-clicking svg {
      transform: scale(0.84);
    }
    .oc-living-cursor svg {
      transition: transform 120ms ease;
    }
    .oc-living-cursor__label {
      margin-top: 14px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #0f172a;
      color: #f8fafc;
      font: 560 11.5px/1.3 system-ui, -apple-system, sans-serif;
      white-space: nowrap;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      border: 1px solid rgba(255, 255, 255, 0.14);
    }
    .oc-living-cursor__label:empty {
      display: none;
    }
    .oc-focus-badge {
      position: absolute;
      top: -12px;
      left: 10px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: min(260px, calc(100vw - 32px));
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--oc-accent, #E8590C);
      color: #FFFFFF;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 12.5px;
      font-weight: 700;
      line-height: 1.3;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.24), 0 0 0 2px #FFFFFF;
    }
    .oc-focus-badge.is-num-only {
      width: 26px;
      height: 26px;
      padding: 0;
      justify-content: center;
      font-size: 13px;
    }
    .oc-focus-badge-num {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.22);
      font-size: 11.5px;
      font-weight: 800;
    }
    .oc-focus-num-dot {
      position: absolute;
      left: -14px;
      top: 50%;
      transform: translateY(-50%);
      width: 24px;
      height: 24px;
      display: none;
      align-items: center;
      justify-content: center;
      border-radius: 999px;
      background: var(--oc-accent, #E8590C);
      color: #FFFFFF;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 12.5px;
      font-weight: 800;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.25), 0 0 0 2.5px #FFFFFF;
    }
    .oc-focus-badge.is-bottom-right {
      top: auto;
      left: auto;
      bottom: 5px;
      right: 10px;
      padding: 2px 9px;
      font-size: 11.5px;
      box-shadow: 0 1px 6px rgba(15, 23, 42, 0.20), 0 0 0 1.5px #FFFFFF;
    }
    @media (max-width: 520px) {
      .oc-focus-num-dot {
        left: -13px;
        width: 22px;
        height: 22px;
        font-size: 11.5px;
      }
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



function resolveBorderRadiusPx(el: Element): number {
  try {
    const raw = window.getComputedStyle(el).borderRadius;
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 2) {
      return clamp(Math.round(parsed) + 4, 10, 28);
    }
  } catch {
    // ignore
  }
  return 14;
}

function isRectComfortableInView(r: Rect, vp: Rect): boolean {
  const marginY = Math.min(84, vp.height * 0.14);
  const marginX = Math.min(24, vp.width * 0.05);
  return (
    r.width > 0 &&
    r.height > 0 &&
    r.y >= marginY &&
    r.y + r.height <= vp.height - marginY &&
    r.x >= marginX &&
    r.x + r.width <= vp.width - marginX
  );
}

function isRectVisibleInView(r: Rect, vp: Rect): boolean {
  return (
    r.width > 0 &&
    r.height > 0 &&
    r.y >= 0 &&
    r.y + r.height <= vp.height &&
    r.x >= 0 &&
    r.x + r.width <= vp.width
  );
}

/** Smoothly scrolls an element into the comfortable center of the viewport if needed (crucial on iPhone). */
async function ensureElementInView(
  el: Element,
  opts: { maxWaitMs?: number; instant?: boolean; requireComfortable?: boolean } = {},
): Promise<void> {
  const vp = getViewportRect();
  const initial = domRectToRect(el.getBoundingClientRect());
  const requireComfortable = opts.requireComfortable ?? true;
  if (requireComfortable ? isRectComfortableInView(initial, vp) : isRectVisibleInView(initial, vp)) return;

  try {
    el.scrollIntoView({
      behavior: opts.instant ? 'auto' : 'smooth',
      block: 'center',
      inline: 'nearest',
    });
  } catch {
    el.scrollIntoView();
  }

  const maxWaitMs = opts.maxWaitMs ?? (opts.instant ? 150 : 340);
  const neededStable = opts.instant ? 1 : 3;

  // Wait briefly until scroll settles so marks render right on the settled rect.
  await new Promise<void>((resolve) => {
    let lastY = el.getBoundingClientRect().top;
    let stableFrames = 0;
    const deadline = performance.now() + maxWaitMs;
    const step = () => {
      const y = el.getBoundingClientRect().top;
      if (Math.abs(y - lastY) < 0.75) {
        stableFrames++;
      } else {
        stableFrames = 0;
        lastY = y;
      }
      if (stableFrames >= neededStable || performance.now() >= deadline) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function strokeLayers(
  d: string,
  inkColor: string,
  inkWidth: number,
  extra: Record<string, string | number> = {},
): { shadow: SVGPathElement; casing: SVGPathElement; ink: SVGPathElement } {
  const common = {
    d,
    fill: 'none',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    ...extra,
  };
  const shadow = svgEl('path', {
    ...common,
    stroke: 'rgba(15, 23, 42, 0.24)',
    'stroke-width': inkWidth + LOOK.casingExtraPt + LOOK.shadowExtraPt,
  });
  const casing = svgEl('path', {
    ...common,
    stroke: '#FFFFFF',
    'stroke-width': inkWidth + LOOK.casingExtraPt,
  });
  const ink = svgEl('path', {
    ...common,
    stroke: inkColor,
    'stroke-width': inkWidth,
  });
  return { shadow, casing, ink };
}

function pathLengthSafe(p: SVGPathElement, fallback = 240): number {
  try {
    const l = p.getTotalLength();
    return Number.isFinite(l) && l > 0 ? l : fallback;
  } catch {
    return fallback;
  }
}

/** A real block: matches the block selector AND carries an id or a card/row marker. */
function isFocusBlock(el: Element): boolean {
  if (!el.matches(FOCUS_BLOCK_SELECTOR)) return false;
  if (el.hasAttribute('data-guide-card') || el.hasAttribute('data-guide-block') || hasBlockClass(el.getAttribute('class'))) return true;
  // K1: an id alone makes a block only on li/tr/article (a titled span like .dv3-tile-head stays a part).
  return el.matches('.card, .med-row, li, tr, article') && (el.hasAttribute('data-guide-id') || el.hasAttribute('data-anchor'));
}


function countBlocksInside(el: Element): number {
  let count = 0;
  for (const child of el.querySelectorAll(FOCUS_BLOCK_SELECTOR)) {
    if (isFocusBlock(child) && ++count >= 2) break;
  }
  return count;
}

function toSnapNode(el: Element): SnapNode {
  const r = el.getBoundingClientRect();
  const block = isFocusBlock(el);
  return {
    interactive: el.matches(FOCUS_INTERACTIVE_SELECTOR),
    block,
    width: r.width,
    height: r.height,
    ...(block ? { blocksInside: countBlocksInside(el) } : {}),
  };
}

/** Resolve the requested card scope. */
function snapFocusTarget(el: Element, item: FocusItemSpec): Element {
  if (item.scope !== "card") return el;
  const ancestors: Element[] = [];
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) ancestors.push(p);
  const vp = { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
  const idx = chooseSnapIndex(toSnapNode(el), ancestors.map(toSnapNode), vp, {
    scope: item.scope,
  });
  if (idx < 0) return el;
  return ancestors[idx]!;
}

/** K1: width of the page content (main column), for the « page container » rule. */
function contentWidth(): number {
  const main = document.querySelector('main');
  const w = main?.getBoundingClientRect().width ?? 0;
  return w > 0 ? Math.min(w, window.innerWidth || w) : window.innerWidth || 1280;
}

const ROW_CANDIDATES =
  FOCUS_BLOCK_SELECTOR + ', [data-guide-id], [data-anchor], a, button, [role="button"], h2, h3, h4, p, dt, dd';

/**
 * K1: an element too big to frame (a section, a page) is replaced by the smallest visible row or card inside it
 * whose text matches the target words, else the words of the person's last sentence. null: frame nothing.
 * A small element is returned as is.
 */
export function refineFrameTarget(el: Element, item: Pick<FocusItemSpec, 'target' | 'label'>, hint?: string): Element | null {
  const vp = { width: window.innerWidth || 1280, height: window.innerHeight || 800 };
  const cw = contentWidth();
  const r = el.getBoundingClientRect();
  // A single card (fewer than 2 rows inside) is framed whole, whatever its height.
  const inside = countBlocksInside(el);
  if (inside < 2 || !isTooBigToFrame(r, vp, cw)) return el;
  const all = Array.from(el.querySelectorAll(ROW_CANDIDATES)).filter((c) => !c.closest('[data-openclicky-ui]'));
  // Blocks (real rows and cards) first; plain text elements only when no block matches.
  const blocks = all.filter((c) => isFocusBlock(c));
  const targetWords = meaningfulWords(`${item.target} ${item.label ?? ''}`);
  const hintWords = meaningfulWords(hint ?? '');
  for (const pool of [blocks, all]) {
    const cands = pool.map((c) => {
      const b = c.getBoundingClientRect();
      return { text: blockVisibleText(c), width: b.width, height: b.height, ...(isFocusBlock(c) ? { blocksInside: countBlocksInside(c) } : {}) };
    });
    const i = pickRowInside(cands, [targetWords, hintWords], vp, cw);
    if (i >= 0) {
      const picked = pool[i]!;
      // A text element: frame its own row or card when it has one that is small enough.
      for (let p: Element | null = picked; p && p !== el; p = p.parentElement) {
        if (isFocusBlock(p) && countBlocksInside(p) < 2) return p;
      }
      return picked;
    }
  }
  return null;
}

/** Visible text of a block, with a space between text nodes ("126 / 78" + "mmHg"). */
function blockVisibleText(el: Element): string {
  const parts: string[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let n = walker.nextNode(); n && total < 2000; n = walker.nextNode()) {
    const t = (n.textContent ?? '').trim();
    if (t) {
      parts.push(t);
      total += t.length;
    }
  }
  return parts.join(' ');
}

export class WebOverlayEngine {
  private readonly focusLayer: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly marksLayer: SVGGElement;
  private readonly cursorEl: HTMLDivElement;
  private readonly cursorLabelEl: HTMLSpanElement;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorClickTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly marks = new Map<string, LiveMark>();
  private readonly markOrder: string[] = [];
  private markSeq = 0;
  private turnEpoch = 1;
  private lastPointerPos: Pt | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  private rafReposition: number | null = null;
  private destroyed = false;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly mutationObserver: MutationObserver;

  private readonly onScrollOrResize = (): void => {
    if (this.destroyed || this.marks.size === 0) return;
    if (this.rafReposition !== null) return;
    this.rafReposition = requestAnimationFrame(() => {
      this.rafReposition = null;
      this.reposition();
    });
  };

  constructor(private readonly container: HTMLElement = document.body, private readonly resolveTarget = resolveTargetElement) {
    ensureFocusStyles();

    this.focusLayer = document.createElement('div');
    this.focusLayer.className = 'oc-focus-layer';
    this.focusLayer.setAttribute('data-openclicky-ui', 'focus-layer');
    this.focusLayer.setAttribute('aria-hidden', 'true');
    this.container.appendChild(this.focusLayer);

    this.svg = svgEl('svg', {
      'data-openclicky-ui': 'overlay',
      'aria-hidden': 'true',
    });
    Object.assign(this.svg.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100dvh',
      pointerEvents: 'none',
      zIndex: '9988',
      overflow: 'visible',
      transition: `opacity ${TIMING.dimMs}ms ease`,
    });

    this.marksLayer = svgEl('g', { 'data-layer': 'marks' });
    this.svg.appendChild(this.marksLayer);
    this.container.appendChild(this.svg);

    this.cursorEl = document.createElement('div');
    this.cursorEl.className = 'oc-living-cursor';
    this.cursorEl.setAttribute('data-openclicky-ui', 'cursor');
    this.cursorEl.setAttribute('aria-hidden', 'true');
    this.cursorEl.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none">' +
      '<path d="M5.5 3.5L19 11.2L12.6 13.1L9.8 19.5L5.5 3.5Z" fill="#0ea5e9" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>' +
      '</svg>';
    this.cursorLabelEl = document.createElement('span');
    this.cursorLabelEl.className = 'oc-living-cursor__label';
    this.cursorEl.appendChild(this.cursorLabelEl);
    this.container.appendChild(this.cursorEl);

    this.syncSvgViewport();
    this.resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(this.onScrollOrResize);
    this.resizeObserver?.observe(container);
    this.mutationObserver = new MutationObserver((records) => {
      if (records.some(({ target }) => !(target instanceof Element ? target : target.parentElement)?.closest('[data-openclicky-ui]'))) this.onScrollOrResize();
    });
    this.mutationObserver.observe(container, { subtree: true, childList: true, characterData: true, attributes: true });

    // Capture-phase scroll listener catches scrolling inside nested containers AND window.
    window.addEventListener('scroll', this.onScrollOrResize, { capture: true, passive: true });
    window.addEventListener('resize', this.onScrollOrResize, { passive: true });
    window.visualViewport?.addEventListener('resize', this.onScrollOrResize);
    window.visualViewport?.addEventListener('scroll', this.onScrollOrResize);
    window.addEventListener('pointerdown', this.onUserPointerDown, { capture: true, passive: true });
    window.addEventListener('keydown', this.onUserKeyDown, { capture: true, passive: true });
  }

  private readonly onUserKeyDown = (e: KeyboardEvent): void => {
    if (this.destroyed || this.marks.size === 0) return;
    if (e.key === 'Escape') {
      this.clear();
    }
  };

  private readonly onUserPointerDown = (e: Event): void => {
    if (this.destroyed || this.marks.size === 0) return;
    const target = e.target as Element | null;
    if (target?.closest('[data-openclicky-ui]')) return;
    // Gently dismiss marks when the user clicks to interact, read, or edit in the app.
    if (target?.closest('button, a, input, select, textarea, [contenteditable="true"], [role="button"], [role="tab"], p, li')) {
      this.clear();
    }
  };

  /** Smoothly glide the living ghost cursor to viewport `(x, y)` and auto-fade after arrival. */
  moveCursorTo(x: number, y: number, opts?: { label?: string; clickPulse?: boolean; lingerMs?: number }): void {
    if (this.destroyed || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const cx = Math.max(4, Math.min((window.innerWidth || 1200) - 24, Math.round(x)));
    const cy = Math.max(4, Math.min((window.innerHeight || 800) - 24, Math.round(y)));
    this.cursorLabelEl.textContent = (opts?.label ?? '').trim().slice(0, 28);
    this.cursorEl.style.transform = `translate3d(${cx}px, ${cy}px, 0) scale(1)`;
    this.cursorEl.classList.add('is-visible');
    if (opts?.clickPulse) {
      this.cursorEl.classList.add('is-clicking');
      if (this.cursorClickTimer) clearTimeout(this.cursorClickTimer);
      this.cursorClickTimer = setTimeout(() => {
        this.cursorEl.classList.remove('is-clicking');
      }, 170);
    }
    if (this.cursorTimer) clearTimeout(this.cursorTimer);
    this.cursorTimer = setTimeout(() => {
      this.hideCursor();
    }, opts?.lingerMs ?? 1700);
  }

  hideCursor(): void {
    if (this.cursorTimer) {
      clearTimeout(this.cursorTimer);
      this.cursorTimer = null;
    }
    if (this.cursorClickTimer) {
      clearTimeout(this.cursorClickTimer);
      this.cursorClickTimer = null;
    }
    this.cursorEl.classList.remove('is-visible', 'is-clicking');
  }

  /** Starts a new conversational turn: the next mark drawn clears marks from older turns. */
  beginTurn(): void {
    this.turnEpoch += 1;
  }

  /** Scrolls an element into view fast (0 ms when visible, max 150 ms otherwise). */
  async scrollToElement(el: Element): Promise<void> {
    await ensureElementInView(el, { maxWaitMs: 150, instant: true, requireComfortable: false });
  }

  /** Brief subtle tap ripple when the AI clicks an element directly (no lingering circle).
   *  K1-B: 0 ms scroll wait when already visible in viewport, max 150 ms when offscreen. */
  async pulseClick(el: Element): Promise<void> {
    await ensureElementInView(el, { maxWaitMs: 150, instant: true, requireComfortable: false });
    this.syncSvgViewport();
    const r = domRectToRect(el.getBoundingClientRect());
    const c = center(r);
    const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    this.moveCursorTo(c.x, c.y, { label, clickPulse: true, lingerMs: 1500 });
    const id = `wm_tap_${++this.markSeq}`;
    const g = svgEl('g', { 'data-tap-ripple': id });
    const ring = svgEl('circle', {
      cx: c.x,
      cy: c.y,
      r: 8,
      fill: 'rgba(14, 165, 233, 0.22)',
      stroke: '#0ea5e9',
      'stroke-width': 2.2,
    });
    g.appendChild(ring);
    this.marksLayer.appendChild(g);

    if (this.isReducedMotion()) {
      setTimeout(() => g.remove(), 220);
      return;
    }

    tween(id, {
      duration: 420,
      easing: easeOutDraw,
      apply: (t) => {
        ring.setAttribute('r', String(8 + t * 26));
        ring.setAttribute('opacity', String(Math.max(0, 1 - t)));
      },
      onDone: () => g.remove(),
    });
  }

  private syncSvgViewport(): void {
    const vp = getViewportRect();
    this.svg.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`);
    this.svg.setAttribute('width', String(vp.width));
    this.svg.setAttribute('height', String(vp.height));
  }

  private isReducedMotion(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  private nextMarkId(kind: WebMarkKind): string {
    this.markSeq += 1;
    return `wm_${kind}_${this.markSeq}`;
  }

  private evictIfNeeded(incomingId: string, maxMarks = MAX_MARKS): void {
    const { evict } = planEviction(this.markOrder, [incomingId], maxMarks);
    for (const id of evict) {
      this.removeMark(id, true);
    }
  }

  private removeMark(id: string, animateFade: boolean): void {
    const m = this.marks.get(id);
    if (!m) return;
    this.marks.delete(id);
    for (const el of [m.targetEl, m.fromEl]) {
      if (el && el !== this.container && ![...this.marks.values()].some((other) => other.targetEl === el || other.fromEl === el)) this.resizeObserver?.unobserve(el);
    }
    const idx = this.markOrder.indexOf(id);
    if (idx !== -1) this.markOrder.splice(idx, 1);
    cancelTweens(id);

    if (m.domBox) {
      const box = m.domBox;
      if (!animateFade || this.isReducedMotion()) {
        box.remove();
      } else {
        box.style.opacity = '0';
        setTimeout(() => box.remove(), TIMING.evictFadeMs);
      }
    }

    if (!animateFade || this.isReducedMotion()) {
      m.group.remove();
      return;
    }

    const startOpacity = Number(m.group.getAttribute('opacity') ?? '1') || 1;
    tween(`fade_${id}`, {
      duration: TIMING.evictFadeMs,
      easing: linear,
      apply: (p) => {
        m.group.setAttribute('opacity', String(Math.max(0, startOpacity * (1 - p))));
      },
      onDone: () => m.group.remove(),
    });
  }

  private otherBounds(excludeId?: string): Rect[] {
    const out: Rect[] = [];
    for (const m of this.marks.values()) {
      if (m.id !== excludeId) out.push(m.bounds);
    }
    return out;
  }

  private buildLabelGroup(targetBounds: Rect, text: string, excludeId?: string, accentColor?: string): SVGGElement {
    const clean = truncateLabel(text, LOOK.labelMaxChars);
    const vp = getViewportRect();
    const textW = estimateTextWidth(clean, LOOK.labelFontPt);
    const size = pillSize(textW);
    const placement = placeLabel(targetBounds, size, this.otherBounds(excludeId), vp);

    const g = svgEl('g', { 'data-part': 'label' });
    const pillFill = accentColor ?? INK.pill;
    const leader = svgEl('line', {
      x1: placement.leader.from.x,
      y1: placement.leader.from.y,
      x2: placement.leader.to.x,
      y2: placement.leader.to.y,
      stroke: pillFill,
      'stroke-width': 1.75,
      'stroke-dasharray': '3 3',
      opacity: 0.72,
    });
    const shadow = svgEl('rect', {
      x: placement.rect.x,
      y: placement.rect.y + 2,
      width: placement.rect.width,
      height: placement.rect.height,
      rx: 999,
      fill: 'rgba(15, 23, 42, 0.22)',
    });
    const bg = svgEl('rect', {
      x: placement.rect.x,
      y: placement.rect.y,
      width: placement.rect.width,
      height: placement.rect.height,
      rx: 999,
      fill: pillFill,
      stroke: 'rgba(255, 255, 255, 0.92)',
      'stroke-width': 1.5,
    });
    const labelEl = svgEl('text', {
      x: placement.rect.x + placement.rect.width / 2,
      y: placement.rect.y + placement.rect.height / 2 + 1,
      fill: '#FFFFFF',
      'font-size': LOOK.labelFontPt,
      'font-weight': 600,
      'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'text-anchor': 'middle',
      'dominant-baseline': 'middle',
    });
    labelEl.textContent = clean;

    g.append(leader, shadow, bg, labelEl);
    return g;
  }

  private ensureFocusBoxDom(mark: LiveMark): void {
    if (mark.domBox) return;
    const palette = FOCUS_PALETTES[mark.color ?? 'ember'];
    const box = document.createElement('div');
    box.className = 'oc-focus-box';
    box.setAttribute('data-mark-id', mark.id);
    box.setAttribute('data-style', mark.focusStyle ?? 'card');
    box.style.setProperty('--oc-accent', palette.accent);
    box.style.setProperty('--oc-tint', palette.tint);
    box.style.setProperty('--oc-tint-strong', palette.tintStrong);
    box.style.setProperty('--oc-glow', palette.glow);

    if (typeof mark.badgeNumber === 'number') {
      const dot = document.createElement('div');
      dot.className = 'oc-focus-num-dot';
      dot.textContent = String(mark.badgeNumber);
      box.appendChild(dot);
    }

    if (typeof mark.badgeNumber === 'number' || mark.label) {
      const badge = document.createElement('div');
      badge.className = 'oc-focus-badge';
      if (typeof mark.badgeNumber === 'number' && !mark.label) {
        badge.classList.add('is-num-only');
        badge.textContent = String(mark.badgeNumber);
      } else {
        if (typeof mark.badgeNumber === 'number') {
          const numSpan = document.createElement('span');
          numSpan.className = 'oc-focus-badge-num';
          numSpan.textContent = String(mark.badgeNumber);
          badge.appendChild(numSpan);
        }
        if (mark.label) {
          const txtSpan = document.createElement('span');
          txtSpan.className = 'oc-focus-badge-text';
          txtSpan.textContent = truncateLabel(mark.label, 30);
          badge.appendChild(txtSpan);
        }
      }
      box.appendChild(badge);
    }

    this.focusLayer.appendChild(box);
    mark.domBox = box;
  }

  private renderFocusBox(mark: LiveMark): void {
    this.ensureFocusBoxDom(mark);
    mark.animatedDone = true;
    this.layoutFocusBoxes();
  }

  /**
   * Lays out all active DOM focus boxes together so vertically stacked rows get a crisp 4px breathing gap
   * and numbered badges move cleanly to the left border (zero overlap with neighboring cards or text).
   */
  private layoutFocusBoxes(): void {
    const vp = getViewportRect();
    interface BoxLayout {
      mark: LiveMark;
      raw: Rect;
      x: number;
      y: number;
      right: number;
      bottom: number;
      inStack: boolean;
    }

    const items: BoxLayout[] = [];
    for (const mark of this.marks.values()) {
      if (!mark.domBox) continue;
      const raw = domRectToRect(mark.targetEl.getBoundingClientRect());
      const offscreen =
        raw.y + raw.height <= 0 || raw.y >= vp.height || raw.x + raw.width <= 0 || raw.x >= vp.width;
      if (offscreen) {
        mark.domBox.style.visibility = 'hidden';
        continue;
      }
      mark.domBox.style.visibility = 'visible';
      const padX = raw.width > 200 ? 10 : 7;
      const padY = raw.height > 44 ? 3 : 5;
      const x = clamp(raw.x - padX, 4, Math.max(4, vp.width - 12));
      const y = clamp(raw.y - padY, 4, Math.max(4, vp.height - 12));
      const w = Math.min(raw.width + padX * 2, vp.width - x - 4);
      const h = Math.max(24, raw.height + padY * 2);
      items.push({ mark, raw, x, y, right: x + w, bottom: y + h, inStack: false });
    }

    items.sort((a, b) => a.raw.y - b.raw.y);

    // Prevent vertical box collisions on stacked list rows (keep a clean 4px gap between neighbors).
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const upper = items[i]!;
        const lower = items[j]!;
        const horizOverlap = Math.min(upper.right, lower.right) - Math.max(upper.x, lower.x);
        if (horizOverlap <= 16) continue;
        if (upper.bottom > lower.y - 4) {
          const seam = Math.round((upper.raw.y + upper.raw.height + lower.raw.y) / 2);
          upper.bottom = Math.max(upper.y + 24, Math.min(upper.bottom, seam - 2));
          lower.y = Math.min(lower.bottom - 24, Math.max(lower.y, seam + 2));
          upper.inStack = true;
          lower.inStack = true;
        }
      }
    }

    for (const item of items) {
      const box = item.mark.domBox!;
      const w = Math.max(24, item.right - item.x);
      const h = Math.max(24, item.bottom - item.y);
      const radius = resolveBorderRadiusPx(item.mark.targetEl);

      box.style.left = `${Math.round(item.x)}px`;
      box.style.top = `${Math.round(item.y)}px`;
      box.style.width = `${Math.round(w)}px`;
      box.style.height = `${Math.round(h)}px`;
      box.style.borderRadius = `${radius}px`;

      const dot = box.querySelector('.oc-focus-num-dot') as HTMLElement | null;
      const badge = box.querySelector('.oc-focus-badge') as HTMLElement | null;
      const badgeNum = box.querySelector('.oc-focus-badge-num') as HTMLElement | null;

      const useLeftDot = item.inStack && dot !== null && item.x >= 18;
      if (dot) {
        dot.style.display = useLeftDot ? 'inline-flex' : 'none';
      }

      if (badge) {
        badge.classList.remove('is-bottom-right');
        badge.style.left = '';
        badge.style.right = '';
        badge.style.top = '';
        badge.style.bottom = '';
        if (item.mark.label) {
          // A label never sits over content: above the top edge (right-aligned), or below if no room.
          badge.style.display = 'inline-flex';
          badge.style.left = 'auto';
          badge.style.right = '8px';
          if (item.y >= 30) {
            badge.style.top = 'auto';
            badge.style.bottom = 'calc(100% + 5px)';
          } else {
            badge.style.top = 'calc(100% + 5px)';
          }
          if (badgeNum) badgeNum.style.display = useLeftDot ? 'none' : 'inline-flex';
        } else if (useLeftDot) {
          badge.style.display = 'none';
        } else {
          // Number only: small dot straddling the top-left corner.
          badge.style.display = 'inline-flex';
          badge.style.top = item.y < 18 ? '6px' : '-12px';
        }
      }

      item.mark.bounds = { x: item.x, y: item.y, width: w, height: h };
    }
  }

  private renderMarkContent(mark: LiveMark, animate: boolean): void {
    this.syncSvgViewport();
    mark.group.replaceChildren();

    const exactRects = mark.textMatch ? resolveTextRangeRects(mark.targetEl, mark.textMatch, mark.occurrenceIndex) : [];
    if (mark.textMatch && !exactRects.length) return;
    const targetRect = exactRects.length ? boundsOf(exactRects.flatMap(({ x, y, width, height }) =>
      [{ x, y }, { x: x + width, y: y + height }])) : domRectToRect(mark.targetEl.getBoundingClientRect());
    const reduced = !animate || this.isReducedMotion();
    const palette = FOCUS_PALETTES[mark.color ?? 'ember'];

    // A focus box keeps the resolved element. Text ranges use the SVG ink layer.
    if (mark.kind === 'focus' && !mark.textMatch) {
      this.renderFocusBox(mark);
      return;
    }

    if (mark.kind === 'underline' || mark.kind === 'callout') {
      mark.bounds = targetRect;
      if (mark.kind === 'callout') {
        mark.group.append(svgEl('circle', { cx: targetRect.x, cy: targetRect.y, r: 5, fill: palette.accent }));
        if (mark.label) mark.group.append(this.buildLabelGroup(targetRect, mark.label, mark.id, palette.accent));
      } else {
        const lines = exactRects.length ? exactRects : getTextLineRects(mark.targetEl);
        for (const line of lines) {
          const y = line.y + line.height + 2;
          const stroke = svgEl('line', { x1: line.x, x2: line.x + line.width, y1: y, y2: y,
            stroke: palette.accent, 'stroke-width': 3, 'stroke-linecap': 'round' });
          mark.group.append(stroke);
        }
      }
      if (!reduced) mark.group.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
      return;
    }

    if (mark.kind === 'circle' || (mark.kind === 'focus' && mark.textMatch)) {
      const rings = (exactRects.length ? exactRects : [targetRect]).map((rect, i) => ellipseRing(rect, mark.seed + i));
      const strokes = rings.map((ring) => {
        const { shadow, casing, ink } = strokeLayers(smoothPath(ring.points), palette.accent, LOOK.strongStrokePt);
        mark.group.append(shadow, casing, ink);
        return { paths: [shadow, casing, ink], length: pathLengthSafe(ink, ring.perimeter) };
      });
      mark.bounds = boundsOf(rings.flatMap((ring) => ring.points));

      const badgeText =
        typeof mark.badgeNumber === 'number' && mark.label
          ? `${mark.badgeNumber}. ${mark.label}`
          : typeof mark.badgeNumber === 'number'
            ? String(mark.badgeNumber)
            : mark.label;
      const labelG = badgeText ? this.buildLabelGroup(mark.bounds, badgeText, mark.id, palette.accent) : null;
      if (labelG) mark.group.appendChild(labelG);

      if (!reduced) {
        for (const { paths, length } of strokes) for (const path of paths) {
          path.setAttribute('stroke-dasharray', String(length));
          path.setAttribute('stroke-dashoffset', String(length));
        }
        if (labelG) labelG.setAttribute('opacity', '0');

        tween(mark.id, {
          duration: Math.max(...rings.map((ring) => ring.drawMs)),
          easing: easeOutDraw,
          drawOn: true,
          apply: (progress) => {
            for (const { paths, length } of strokes) for (const path of paths) {
              path.setAttribute('stroke-dashoffset', String(Math.max(0, length * (1 - progress))));
            }
          },
          onDone: () => {
            mark.animatedDone = true;
            for (const p of strokes.flatMap(({ paths }) => paths)) {
              p.removeAttribute('stroke-dasharray');
              p.removeAttribute('stroke-dashoffset');
            }
            if (labelG) {
              tween(mark.id, {
                duration: TIMING.labelFadeMs,
                easing: easeOutDraw,
                apply: (t) => labelG.setAttribute('opacity', String(t)),
              });
            }
          },
        });
      } else {
        mark.animatedDone = true;
      }
      return;
    }

    if (mark.kind === 'arrow') {
      const fromRect = mark.fromEl ? domRectToRect(mark.fromEl.getBoundingClientRect()) : targetRect;
      const fromPt = center(fromRect);
      const toPt = center(targetRect);
      const toEdge = {
        x: clamp(fromPt.x, targetRect.x - 4, targetRect.x + targetRect.width + 4),
        y: clamp(fromPt.y, targetRect.y - 4, targetRect.y + targetRect.height + 4),
      };
      const fromEdge = {
        x: clamp(toPt.x, fromRect.x - 4, fromRect.x + fromRect.width + 4),
        y: clamp(toPt.y, fromRect.y - 4, fromRect.y + fromRect.height + 4),
      };
      const geom = arrowGeometry(fromEdge, toEdge);

      if (geom.kind === 'pointer') {
        this.renderPointerInto(mark, toPt, reduced);
        return;
      }

      const shaft = strokeLayers(geom.shaft, palette.accent, LOOK.strongStrokePt);
      const h1 = strokeLayers(geom.heads[0], palette.accent, LOOK.strongStrokePt);
      const h2 = strokeLayers(geom.heads[1], palette.accent, LOOK.strongStrokePt);

      mark.group.append(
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

      mark.bounds = boundsOf([geom.start, geom.control, geom.end, geom.headTips[0], geom.headTips[1]]);
      const midPt = quadPoint(geom.start, geom.control, geom.end, 0.5);
      const labelAnchor: Rect = { x: midPt.x - 10, y: midPt.y - 10, width: 20, height: 20 };
      const labelG = mark.label ? this.buildLabelGroup(labelAnchor, mark.label, mark.id) : null;
      if (labelG) mark.group.appendChild(labelG);

      if (!reduced) {
        const sLen = pathLengthSafe(shaft.ink, geom.length);
        const h1Len = pathLengthSafe(h1.ink, LOOK.arrowHeadPt);
        const h2Len = pathLengthSafe(h2.ink, LOOK.arrowHeadPt);

        for (const p of [shaft.shadow, shaft.casing, shaft.ink]) {
          p.setAttribute('stroke-dasharray', String(sLen));
          p.setAttribute('stroke-dashoffset', String(sLen));
        }
        for (const p of [h1.shadow, h1.casing, h1.ink]) {
          p.setAttribute('stroke-dasharray', String(h1Len));
          p.setAttribute('stroke-dashoffset', String(h1Len));
        }
        for (const p of [h2.shadow, h2.casing, h2.ink]) {
          p.setAttribute('stroke-dasharray', String(h2Len));
          p.setAttribute('stroke-dashoffset', String(h2Len));
        }
        if (labelG) labelG.setAttribute('opacity', '0');

        tween(mark.id, {
          duration: TIMING.arrowShaftMs,
          easing: easeOutDraw,
          drawOn: true,
          apply: (t) => {
            const off = Math.max(0, sLen * (1 - t));
            shaft.shadow.setAttribute('stroke-dashoffset', String(off));
            shaft.casing.setAttribute('stroke-dashoffset', String(off));
            shaft.ink.setAttribute('stroke-dashoffset', String(off));
          },
          onDone: () => {
            for (const p of [shaft.shadow, shaft.casing, shaft.ink]) {
              p.removeAttribute('stroke-dasharray');
              p.removeAttribute('stroke-dashoffset');
            }
            tween(mark.id, {
              duration: TIMING.arrowHeadMs,
              easing: easeOutDraw,
              drawOn: true,
              apply: (t) => {
                const o1 = Math.max(0, h1Len * (1 - t));
                const o2 = Math.max(0, h2Len * (1 - t));
                h1.shadow.setAttribute('stroke-dashoffset', String(o1));
                h1.casing.setAttribute('stroke-dashoffset', String(o1));
                h1.ink.setAttribute('stroke-dashoffset', String(o1));
                h2.shadow.setAttribute('stroke-dashoffset', String(o2));
                h2.casing.setAttribute('stroke-dashoffset', String(o2));
                h2.ink.setAttribute('stroke-dashoffset', String(o2));
              },
              onDone: () => {
                mark.animatedDone = true;
                for (const p of [h1.shadow, h1.casing, h1.ink, h2.shadow, h2.casing, h2.ink]) {
                  p.removeAttribute('stroke-dasharray');
                  p.removeAttribute('stroke-dashoffset');
                }
                if (labelG) {
                  tween(mark.id, {
                    duration: TIMING.labelFadeMs,
                    easing: easeOutDraw,
                    apply: (t) => labelG.setAttribute('opacity', String(t)),
                  });
                }
              },
            });
          },
        });
      } else {
        mark.animatedDone = true;
      }
      return;
    }

    if (mark.kind === 'highlight') {
      const lineRects = exactRects.length ? exactRects : getTextLineRects(mark.targetEl);
      const bands = highlightBands(lineRects, mark.seed);
      const allPts: Pt[] = [];

      bands.forEach((band, idx) => {
        allPts.push(
          { x: band.rect.x, y: band.rect.y },
          { x: band.rect.x + band.rect.width, y: band.rect.y + band.rect.height },
        );
        const clipId = `${mark.id}_clip_${idx}`;
        const clip = svgEl('clipPath', { id: clipId });
        const clipRect = svgEl('rect', {
          x: band.rect.x - 4,
          y: band.rect.y - 4,
          width: reduced ? band.rect.width + 8 : 0,
          height: band.rect.height + 10,
        });
        clip.appendChild(clipRect);

        const fillPath = svgEl('path', {
          d: band.d,
          fill: INK.marker,
          'fill-opacity': 0.36,
          'clip-path': `url(#${clipId})`,
        });
        const underline = svgEl('line', {
          x1: band.underline.x1,
          y1: band.underline.y1,
          x2: band.underline.x2,
          y2: band.underline.y2,
          stroke: palette.accent,
          'stroke-width': 2.2,
          'stroke-linecap': 'round',
          opacity: 0.72,
          'clip-path': `url(#${clipId})`,
        });
        mark.group.append(clip, fillPath, underline);

        if (!reduced) {
          tween(mark.id, {
            delay: Math.min(220 - TIMING.highlightLineMs, band.delayMs),
            duration: TIMING.highlightLineMs,
            easing: easeOutDraw,
            drawOn: true,
            apply: (t) => {
              clipRect.setAttribute('width', String((band.rect.width + 8) * t));
            },
            onDone: () => {
              if (idx === bands.length - 1) mark.animatedDone = true;
            },
          });
        }
      });

      mark.bounds = allPts.length ? boundsOf(allPts) : targetRect;
      if (mark.label) {
        const labelG = this.buildLabelGroup(mark.bounds, mark.label, mark.id);
        mark.group.appendChild(labelG);
      }
      if (reduced) mark.animatedDone = true;
      return;
    }

    // pointer
    this.renderPointerInto(mark, center(targetRect), reduced);
  }

  private renderPointerInto(mark: LiveMark, targetPt: Pt, reduced: boolean): void {
    const vp = getViewportRect();
    const startPt = this.lastPointerPos ?? pointerEntry(targetPt, vp);
    const control = pointerGlideControl(startPt, targetPt);

    const g = svgEl('g', { transform: `translate(${targetPt.x}, ${targetPt.y})` });
    const ring = svgEl('circle', {
      cx: 0,
      cy: 0,
      r: LOOK.pointerRingPt / 2,
      fill: 'rgba(232, 89, 12, 0.14)',
      stroke: INK.tutor,
      'stroke-width': 2.5,
    });
    const dotCasing = svgEl('circle', {
      cx: 0,
      cy: 0,
      r: LOOK.pointerDotPt / 2 + 2,
      fill: '#FFFFFF',
    });
    const dot = svgEl('circle', {
      cx: 0,
      cy: 0,
      r: LOOK.pointerDotPt / 2,
      fill: INK.tutor,
    });
    g.append(ring, dotCasing, dot);
    mark.group.appendChild(g);

    const r = LOOK.pointerRingPt / 2;
    mark.bounds = { x: targetPt.x - r, y: targetPt.y - r, width: r * 2, height: r * 2 };
    const labelG = mark.label ? this.buildLabelGroup(mark.bounds, mark.label, mark.id) : null;
    if (labelG) mark.group.appendChild(labelG);

    if (!reduced) {
      const d = dist(startPt, targetPt);
      const glideMs = pointerGlideMs(d);
      g.setAttribute('transform', `translate(${startPt.x}, ${startPt.y})`);
      if (labelG) labelG.setAttribute('opacity', '0');

      tween(mark.id, {
        duration: glideMs,
        easing: easeInOut,
        drawOn: true,
        apply: (t) => {
          const p = quadPoint(startPt, control, targetPt, t);
          g.setAttribute('transform', `translate(${p.x}, ${p.y})`);
        },
        onDone: () => {
          this.lastPointerPos = targetPt;
          if (labelG) {
            tween(mark.id, {
              duration: TIMING.labelFadeMs,
              easing: easeOutDraw,
              apply: (t) => labelG.setAttribute('opacity', String(t)),
            });
          }
          tween(mark.id, {
            duration: TIMING.pulseMs,
            easing: linear,
            apply: (t) => {
              const s = pulseScale(t);
              ring.setAttribute('transform', `scale(${s})`);
            },
            onDone: () => {
              ring.removeAttribute('transform');
              mark.animatedDone = true;
            },
          });
        },
      });
    } else {
      this.lastPointerPos = targetPt;
      mark.animatedDone = true;
    }
  }

  /** K1: the person's last sentence; picks the row inside a section too big to frame. */
  private speechHint = '';
  setSpeechHint(text: string): void {
    this.speechHint = (text ?? '').slice(0, 300);
  }

  private async addMark(
    kind: WebMarkKind,
    target: string,
    label?: string,
    fromTarget?: string,
    opts: MarkDrawOptions = {},
    extra?: { color?: FocusColor; focusStyle?: FocusStyle; badgeNumber?: number; targetEl?: Element },
  ): Promise<{ ok: boolean; id?: string; resolvedText?: string; error?: string }> {
    const resolved = extra?.targetEl?.isConnected ? extra.targetEl : this.resolveTarget(target);
    if (!resolved) {
      return { ok: false, error: `Target "${target}" not found on current page` };
    }
    // K1: a circle or highlight on a section frames the matching row inside it, or nothing.
    const literal = target.trim();
    const inferredText = !extra?.targetEl && !opts.textMatch && literal && resolveTextRangeRects(resolved, literal).length ? literal : undefined;
    const textMatch = opts.textMatch ?? inferredText;
    const targetEl = extra?.targetEl || textMatch || (kind !== 'circle' && kind !== 'focus') ? resolved : refineFrameTarget(resolved, { target, label }, this.speechHint);
    if (!targetEl) {
      return { ok: false, error: `"${target}" est une section entière et aucune ligne ne correspond : rien n'est entouré.` };
    }

    let fromEl: Element | undefined;
    if (kind === 'arrow') {
      if (!fromTarget) return { ok: false, error: 'Arrow requires a "from" target' };
      const resolvedFrom = this.resolveTarget(fromTarget);
      if (!resolvedFrom) {
        return { ok: false, error: `Source target "${fromTarget}" not found on current page` };
      }
      fromEl = resolvedFrom;
    }

    if (textMatch && !resolveTextRangeRects(targetEl, textMatch, opts.occurrenceIndex).length) {
      return { ok: false, error: 'Texte introuvable dans la cible.' };
    }
    const epoch = this.turnEpoch;
    if (!opts.skipScroll) {
      await ensureElementInView(targetEl);
    }

    if (this.destroyed || epoch !== this.turnEpoch) return { ok: false, error: "Action interrompue." };
    this.pauseLinger();
    this.setDimmed(false);

    if (!opts.preserveExisting) {
      // Clear marks left over from older conversational turns before drawing in this turn.
      const staleIds = marksFromOlderTurns(
        [...this.marks.values()].map((m, i) => ({ id: m.id, epoch: m.epoch, order: i })),
        this.turnEpoch,
      );
      for (const staleId of staleIds) this.removeMark(staleId, true);
    }

    const id = this.nextMarkId(kind);
    this.evictIfNeeded(id, opts.maxMarks ?? MAX_MARKS);

    const group = svgEl('g', { 'data-mark-id': id, 'data-mark-kind': kind });
    this.marksLayer.appendChild(group);

    const mark: LiveMark = {
      id,
      kind,
      seed: `${id}:${target}`,
      target,
      fromTarget,
      targetEl,
      fromEl,
      textMatch,
      occurrenceIndex: opts.occurrenceIndex,
      label,
      color: extra?.color ?? 'ember',
      focusStyle: extra?.focusStyle ?? 'card',
      badgeNumber: extra?.badgeNumber,
      group,
      bounds: domRectToRect(targetEl.getBoundingClientRect()),
      animatedDone: false,
      epoch: this.turnEpoch,
    };

    this.resizeObserver?.observe(targetEl);
    if (fromEl) this.resizeObserver?.observe(fromEl);
    this.marks.set(id, mark);
    this.markOrder.push(id);
    this.renderMarkContent(mark, true);

    return {
      ok: true,
      id,
      resolvedText: (targetEl.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    };
  }

  /**
   * Highlights 1 element with a crisp DOM-native hover/card spotlight, rounded box, tint, or tight circle,
   * optionally carrying a numbered badge (1, 2, 3) and label.
   */
  async focus(spec: FocusItemSpec, opts?: MarkDrawOptions, targetEl?: Element) {
    const kind: WebMarkKind = spec.style === 'circle' ? 'circle' : 'focus';
    const resolved = targetEl ?? this.resolveTarget(spec.target);
    const textMatch = spec.scope === 'card' ? undefined : spec.textMatch ??
      (resolved && resolveTextRangeRects(resolved, spec.target.trim()).length ? spec.target.trim() : undefined);
    return this.addMark(kind, spec.target, spec.label, undefined, { ...opts, textMatch, occurrenceIndex: spec.occurrenceIndex }, {
      color: spec.color ?? 'ember',
      focusStyle: spec.style ?? 'card',
      badgeNumber: spec.number,
      targetEl: resolved ? snapFocusTarget(resolved, spec) : undefined,
    });
  }

  /**
   * Highlights up to 6 DOM elements at once. Non-interactive targets (title, value, pill) snap to their
   * card/row block; items that land on the same block merge into one mark; labels that only repeat
   * visible text are dropped; numbers 1..n appear only when 2+ marks remain.
   */
  async focusMany(items: FocusItemSpec[], context?: { hint?: string }): Promise<{
    ok: boolean;
    shown: Array<{
      target: string;
      resolvedId?: string;
      number?: number;
      color: FocusColor;
      style: FocusStyle;
      label?: string;
      resolvedText?: string;
    }>;
    missing: string[];
    found?: boolean;
    tooBig?: string[];
    next?: string;
  }> {
    const list = items.slice(0, 6);
    if (list.length === 0) return { ok: false, shown: [], missing: [] };
    const tooBig: string[] = [];

    this.clear();

    const missing: string[] = [];
    const planned: Array<{
      key: string;
      element: Element;
      spec: FocusItemSpec;
      target: string;
      label?: string;
      color: FocusColor | undefined;
      style?: FocusStyle;
      blockText: string;
    }> = [];
    for (const item of list) {
      const el = this.resolveTarget(item.target);
      if (!el) {
        missing.push(item.target);
        continue;
      }
      const textMatch = item.scope === 'card' ? undefined : item.textMatch ??
        (resolveTextRangeRects(el, item.target.trim()).length ? item.target.trim() : undefined);
      const snapped = textMatch ? el : refineFrameTarget(snapFocusTarget(el, item), item, context?.hint ?? this.speechHint);
      if (!snapped) {
        tooBig.push(item.target);
        missing.push(item.target);
        continue;
      }
      planned.push({
        key: JSON.stringify([snapped.getAttribute("data-guide-id") ?? snapped.getAttribute("data-anchor") ?? snapped.getAttribute("data-oc-ref") ?? list.indexOf(item), textMatch, item.occurrenceIndex]),
        element: snapped,
        spec: { ...item, textMatch },
        target: item.target,
        label: item.label,
        color: item.color,
        style: item.style,
        blockText: blockVisibleText(snapped),
      });
    }

    const merged = mergeFocusItems(planned);
    const shown: Array<{
      target: string;
      resolvedId?: string;
      number?: number;
      color: FocusColor;
      style: FocusStyle;
      label?: string;
      resolvedText?: string;
    }> = [];

    for (let i = 0; i < merged.length; i++) {
      const m = merged[i]!;
      const { element, spec } = planned.find((item) => item.key === m.key)!;
      const color = m.color ?? FOCUS_COLOR_CYCLE[i % FOCUS_COLOR_CYCLE.length]!;
      const style = m.style ?? 'card';
      const res = await this.focus(
        { ...spec, target: m.target, label: m.label, number: m.number, color, style },
        {
          skipScroll: i > 0, // Scroll comfortably to the first item only
          maxMarks: 6,
          preserveExisting: true,
        },
        element,
      );
      if (res.ok) {
        shown.push({
          target: m.target,
          resolvedId: element.getAttribute('data-guide-id') ?? element.getAttribute('data-anchor') ?? element.getAttribute('data-oc-ref') ?? undefined,
          number: m.number,
          color,
          style,
          label: m.label,
          resolvedText: res.resolvedText,
        });
      } else {
        missing.push(m.target);
      }
    }

    const found = shown.length > 0;
    return {
      ok: found,
      found,
      shown,
      missing,
      ...(tooBig.length
        ? {
            tooBig,
            ...(found ? {} : { next: "Aucune ligne ne correspond dans cette section : dis-le en une phrase, puis appelle search_record." }),
          }
        : {}),
    };
  }

  underline(target: string, opts?: MarkDrawOptions) {
    return this.addMark('underline', target, undefined, undefined, opts);
  }

  callout(target: string, label: string, opts?: MarkDrawOptions) {
    return this.addMark('callout', target, label, undefined, opts);
  }

  async circle(target: string, label?: string, opts?: MarkDrawOptions) {
    return this.addMark('circle', target, label, undefined, opts);
  }

  async arrow(from: string, to: string, label?: string, opts?: MarkDrawOptions) {
    return this.addMark('arrow', to, label, from, opts);
  }

  async highlight(target: string, label?: string, opts?: MarkDrawOptions) {
    return this.addMark('highlight', target, label, undefined, opts);
  }

  async pointAt(target: string, label?: string, opts?: MarkDrawOptions) {
    return this.addMark('pointer', target, label, undefined, opts);
  }

  /** Re-anchors every live mark to its live DOM element rect (called on scroll/resize/layout change). */
  reposition(): void {
    if (this.destroyed || this.marks.size === 0) return;
    this.syncSvgViewport();
    const vp = getViewportRect();

    for (const mark of [...this.marks.values()]) {
      if (!mark.targetEl.isConnected || (mark.fromEl && !mark.fromEl.isConnected)) {
        this.removeMark(mark.id, false);
        continue;
      }
      const tr = mark.targetEl.getBoundingClientRect();
      const offscreen = tr.bottom < 0 || tr.top > vp.height || tr.right < 0 || tr.left > vp.width;

      if (mark.domBox) {
        mark.domBox.style.visibility = offscreen ? 'hidden' : 'visible';
        continue;
      }

      mark.group.style.visibility = offscreen ? 'hidden' : 'visible';
      if (!offscreen && mark.animatedDone) {
        this.renderMarkContent(mark, false);
      }
    }
    this.layoutFocusBoxes();
  }

  /** D9 barge-in dimming: smoothly dim marks while user interrupts / speaks. */
  setDimmed(dimmed: boolean): void {
    const op = dimmed ? String(TIMING.dimOpacity) : '1';
    this.svg.style.opacity = op;
    this.focusLayer.style.opacity = op;
  }

  /** Compresses any in-flight draw-on animations to finish cleanly within <= 100 ms. */
  finishInFlight(): void {
    finishDrawing(TIMING.finishDrawingMs);
  }

  /** Starts a linger timer to fade out marks gently after the AI finishes speaking. */
  startLinger(ms = 3500): void {
    this.pauseLinger();
    if (this.marks.size === 0) return;
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      this.clear();
    }, ms);
  }

  pauseLinger(): void {
    if (this.lingerTimer !== null) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = null;
    }
  }

  clear(): void {
    this.pauseLinger();
    for (const id of [...this.marks.keys()]) {
      this.removeMark(id, true);
    }
  }

  getActiveMarks(): ActiveMarkInfo[] {
    return [...this.marks.values()].map((m) => ({
      id: m.id,
      kind: m.kind,
      target: m.target,
      fromTarget: m.fromTarget,
      label: m.label,
      color: m.color,
      number: m.badgeNumber,
      rect: { ...m.bounds },
    }));
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.mutationObserver.disconnect();
    this.pauseLinger();
    if (this.rafReposition !== null) cancelAnimationFrame(this.rafReposition);
    window.removeEventListener('scroll', this.onScrollOrResize, { capture: true });
    window.removeEventListener('resize', this.onScrollOrResize);
    window.visualViewport?.removeEventListener('resize', this.onScrollOrResize);
    window.visualViewport?.removeEventListener('scroll', this.onScrollOrResize);
    window.removeEventListener('pointerdown', this.onUserPointerDown, { capture: true });
    window.removeEventListener('keydown', this.onUserKeyDown, { capture: true });
    this.hideCursor();
    for (const id of [...this.marks.keys()]) cancelTweens(id);
    this.marks.clear();
    this.markOrder.length = 0;
    this.cursorEl.remove();
    this.focusLayer.remove();
    this.svg.remove();
  }
}
