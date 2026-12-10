// SVG builders for each mark kind (SPEC §F.1). One <g data-command-id> per mark.
// Geometry is computed by ./geometry (pure); this file only creates elements and schedules tweens.
import type { GlobalPoint as Pt, GlobalRect as Rect, OverlayDrawCommand } from '../shared/contracts';
import { globalRectToOverlayLocal, globalToOverlayLocal } from '../shared/coords';
import {
  INK, LOOK, TIMING,
  arrowGeometry, boundsOf, catmullRomResample, easeInOut, easeOutDraw, ellipseRing, haloFor,
  highlightBands, inflate, linear, pathDrawMs, pillSize, placeLabel, pointerEntry, pointerGlideControl,
  pointerGlideMs, polylineLength, pulseScale, quadPoint, smoothPath, truncateLabel,
} from './geometry';
import { tween } from './tween';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  parent?: Element,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.appendChild(el);
  return el;
}

export interface MarkContext {
  origin: Pt; // displayOrigin (GlobalPt of this overlay's top-left)
  screen: Rect; // OverlayLocal rect of the display
  reducedMotion: boolean;
  layer: SVGGElement;
  defs: SVGDefsElement;
  obstacles(): Rect[]; // OverlayLocal shape bounds of the other live marks
  lastPointerAt(): Pt | null; // OverlayLocal position of the current pointer, if any
}

export interface BuiltMark {
  g: SVGGElement;
  /** OverlayLocal bounds of the main shape (no label). */
  shapeBounds: Rect;
  /** OverlayLocal bounds of the label pill, if any. */
  labelBounds?: Rect;
  /** ms after creation when the draw-on is complete (0 with reduced motion). */
  drawMs: number;
  /** Current pointer position for pointer marks (OverlayLocal). */
  pointerAt?: Pt;
}

const inkColor = (ink: OverlayDrawCommand['ink']): string => (ink === 'user' ? INK.user : INK.tutor);
const strokeWidth = (cmd: OverlayDrawCommand): number =>
  cmd.emphasis === 'strong' ? LOOK.strongStrokePt : LOOK.strokePt;
const cssId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');

/** Shadow + casing + ink: three stacked paths sharing one `d` (D11). */
function strokeStack(parent: Element, d: string, color: string, width: number, dash?: string): SVGPathElement[] {
  const common = { d, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } as Record<string, string | number>;
  if (dash) common['stroke-dasharray'] = dash;
  const shadow = svg('path', { ...common, class: 'shadow', stroke: INK.pill, 'stroke-opacity': 0.35, 'stroke-width': width + LOOK.casingExtraPt + LOOK.shadowExtraPt }, parent);
  const casing = svg('path', { ...common, class: 'casing', stroke: '#FFFFFF', 'stroke-opacity': 0.9, 'stroke-width': width + LOOK.casingExtraPt }, parent);
  const ink = svg('path', { ...common, class: 'ink', stroke: color, 'stroke-width': width }, parent);
  return [shadow, casing, ink];
}

/** Draw-on with stroke-dashoffset over every path of a stack. */
function drawOn(owner: string, paths: SVGPathElement[], ms: number, ctx: MarkContext, delay = 0, easing = easeOutDraw): void {
  const L = Math.max(1, paths[paths.length - 1]!.getTotalLength());
  if (ctx.reducedMotion || ms <= 0) return;
  for (const p of paths) {
    p.setAttribute('stroke-dasharray', `${L} ${L + 8}`);
    p.setAttribute('stroke-dashoffset', String(L));
  }
  tween(owner, {
    delay,
    duration: ms,
    easing,
    drawOn: true,
    apply: (k) => {
      for (const p of paths) {
        p.style.visibility = k <= 0.001 ? 'hidden' : 'visible';
        p.setAttribute('stroke-dashoffset', String(L * (1 - k)));
      }
    },
    onDone: () => {
      for (const p of paths) {
        p.removeAttribute('stroke-dasharray');
        p.removeAttribute('stroke-dashoffset');
        p.style.visibility = 'visible';
      }
    },
  });
}

function fadeIn(owner: string, el: SVGElement, ms: number, delay = 0, drawOnFlag = true): void {
  tween(owner, {
    delay,
    duration: ms,
    easing: linear,
    drawOn: drawOnFlag,
    apply: (k) => el.setAttribute('opacity', String(k)),
  });
}

// ── label pill ─────────────────────────────────────────────
function buildLabel(
  owner: string,
  text: string,
  target: Rect,
  ctx: MarkContext,
  parent: SVGGElement,
  delay: number,
  leaderToPoint?: Pt,
): Rect {
  const g = svg('g', { class: 'label', opacity: 0 }, parent);
  const label = truncateLabel(text);
  const t = svg('text', { class: 'label-text', fill: '#FFFFFF', 'dominant-baseline': 'central' }, g);
  t.textContent = label;
  const textW = t.getComputedTextLength() || label.length * LOOK.labelFontPt * 0.56;
  const size = pillSize(textW);
  const place = placeLabel(target, size, ctx.obstacles(), ctx.screen);
  const r = place.rect;
  const leaderTo = leaderToPoint ?? place.leader.to;
  const gapLen = Math.hypot(place.leader.from.x - leaderTo.x, place.leader.from.y - leaderTo.y);
  if (gapLen > 3) {
    const d = `M${place.leader.from.x} ${place.leader.from.y}L${leaderTo.x} ${leaderTo.y}`;
    svg('path', { d, class: 'leader-casing', stroke: '#FFFFFF', 'stroke-opacity': 0.75, 'stroke-width': 3, 'stroke-linecap': 'round' }, g);
    svg('path', { d, class: 'leader', stroke: INK.pill, 'stroke-opacity': 0.85, 'stroke-width': 1, 'stroke-linecap': 'round' }, g);
  }
  const pill = svg('rect', {
    class: 'pill', x: r.x, y: r.y, width: r.width, height: r.height, rx: 8, ry: 8,
    fill: INK.pill, 'fill-opacity': 0.92, filter: 'url(#pill-shadow)',
  });
  g.insertBefore(pill, t);
  t.setAttribute('x', String(r.x + LOOK.labelPadX));
  t.setAttribute('y', String(r.y + r.height / 2 + 0.5));
  if (ctx.reducedMotion) {
    fadeIn(owner, g, TIMING.reducedMotionFadeMs, 0);
  } else {
    tween(owner, {
      delay,
      duration: TIMING.labelFadeMs,
      easing: easeOutDraw,
      drawOn: true,
      apply: (k) => {
        g.setAttribute('opacity', String(k));
        g.setAttribute('transform', `translate(0 ${(1 - k) * TIMING.labelRisePt})`);
      },
    });
  }
  return r;
}

// ── coarse: dashed halo only (D11) ─────────────────────────
function buildCoarse(cmd: OverlayDrawCommand, bounds: Rect, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const h = haloFor(bounds);
  const d = `M${h.cx - h.r} ${h.cy}a${h.r} ${h.r} 0 1 0 ${2 * h.r} 0a${h.r} ${h.r} 0 1 0 ${-2 * h.r} 0`;
  const shape = svg('g', { class: 'shape halo', opacity: 0 }, g);
  strokeStack(shape, d, inkColor(cmd.ink), strokeWidth(cmd), '6 5');
  fadeIn(cmd.id, shape, ctx.reducedMotion ? TIMING.reducedMotionFadeMs : TIMING.coarseFadeMs);
  const sb = { x: h.cx - h.r, y: h.cy - h.r, width: 2 * h.r, height: 2 * h.r };
  return { g, shapeBounds: inflate(sb, strokeWidth(cmd)), drawMs: TIMING.coarseFadeMs };
}

// ── per-kind builders ──────────────────────────────────────
function buildCircle(cmd: Extract<OverlayDrawCommand, { kind: 'circle' }>, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const rect = globalRectToOverlayLocal(cmd.rect, ctx.origin);
  const ring = ellipseRing(rect, cmd.id);
  const shape = svg('g', { class: 'shape ring' }, g);
  const paths = strokeStack(shape, smoothPath(ring.points), inkColor(cmd.ink), strokeWidth(cmd));
  drawOn(cmd.id, paths, ring.drawMs, ctx);
  const shapeBounds = inflate(boundsOf(ring.points), strokeWidth(cmd) / 2 + 2);
  let labelBounds: Rect | undefined;
  if (cmd.label) labelBounds = buildLabel(cmd.id, cmd.label, shapeBounds, ctx, g, ring.drawMs * 0.7);
  return { g, shapeBounds, labelBounds, drawMs: ctx.reducedMotion ? 0 : ring.drawMs + (cmd.label ? TIMING.labelFadeMs : 0) };
}

function buildHighlight(cmd: OverlayDrawCommand & { kind: 'highlight' | 'spotlight' }, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const rects = (cmd.kind === 'highlight' ? cmd.rects : [cmd.rect]).map((r) => globalRectToOverlayLocal(r, ctx.origin));
  const bands = highlightBands(rects, cmd.id);
  const shape = svg('g', { class: 'shape bands' }, g);
  const underlineColor = inkColor(cmd.ink === 'marker' ? 'tutor' : cmd.ink);
  let lastEnd = 0;
  bands.forEach((b, i) => {
    const clipId = `clip-${cssId(cmd.id)}-${i}`;
    const clip = svg('clipPath', { id: clipId }, ctx.defs);
    const clipRect = svg('rect', { x: b.rect.x - 3, y: b.rect.y - 4, width: ctx.reducedMotion ? b.rect.width + 6 : 0, height: b.rect.height + 10 }, clip);
    const lg = svg('g', { 'clip-path': `url(#${clipId})` }, shape);
    svg('path', { d: b.d, class: 'band', fill: INK.marker, 'fill-opacity': 0.38 }, lg);
    svg('line', {
      class: 'underline', x1: b.underline.x1, y1: b.underline.y1, x2: b.underline.x2, y2: b.underline.y2,
      stroke: underlineColor, 'stroke-width': 2, 'stroke-linecap': 'round',
    }, lg);
    if (!ctx.reducedMotion) {
      const full = b.rect.width + 6;
      tween(cmd.id, {
        delay: b.delayMs,
        duration: TIMING.highlightLineMs,
        easing: easeOutDraw,
        drawOn: true,
        apply: (k) => clipRect.setAttribute('width', String(full * k)),
      });
    }
    lastEnd = Math.max(lastEnd, b.delayMs + TIMING.highlightLineMs);
    // Clip paths are kept with the mark so they are removed with it.
    clip.dataset['owner'] = cmd.id;
  });
  if (ctx.reducedMotion) fadeIn(cmd.id, shape, TIMING.reducedMotionFadeMs);
  const shapeBounds = boundsOf(bands.flatMap((b) => [{ x: b.rect.x, y: b.rect.y }, { x: b.rect.x + b.rect.width, y: b.rect.y + b.rect.height + 2 }]));
  let labelBounds: Rect | undefined;
  if (cmd.label) labelBounds = buildLabel(cmd.id, cmd.label, shapeBounds, ctx, g, lastEnd * 0.7);
  return { g, shapeBounds, labelBounds, drawMs: ctx.reducedMotion ? 0 : lastEnd };
}

function buildArrow(cmd: Extract<OverlayDrawCommand, { kind: 'arrow' }>, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const from = globalToOverlayLocal(cmd.from, ctx.origin);
  const to = globalToOverlayLocal(cmd.to, ctx.origin);
  const geo = arrowGeometry(from, to);
  if (geo.kind === 'pointer') return buildPointerAt(cmd, geo.at, ctx, g);
  const shape = svg('g', { class: 'shape arrow' }, g);
  const color = inkColor(cmd.ink);
  const w = strokeWidth(cmd);
  const shaft = strokeStack(shape, geo.shaft, color, w);
  const h1 = strokeStack(shape, geo.heads[0], color, w);
  const h2 = strokeStack(shape, geo.heads[1], color, w);
  // Keep casings under every ink: move all shadows/casings first.
  for (const stack of [shaft, h1, h2]) { shape.insertBefore(stack[1]!, shape.firstChild); shape.insertBefore(stack[0]!, shape.firstChild); }
  drawOn(cmd.id, shaft, TIMING.arrowShaftMs, ctx);
  drawOn(cmd.id, h1, TIMING.arrowHeadMs, ctx, TIMING.arrowShaftMs, linear);
  drawOn(cmd.id, h2, TIMING.arrowHeadMs, ctx, TIMING.arrowShaftMs + TIMING.arrowHeadMs, linear);
  const pts: Pt[] = [];
  for (let i = 0; i <= 16; i++) pts.push(quadPoint(geo.start, geo.control, geo.end, i / 16));
  pts.push(...geo.headTips);
  const shapeBounds = inflate(boundsOf(pts), w / 2 + 2);
  const total = TIMING.arrowShaftMs + 2 * TIMING.arrowHeadMs;
  let labelBounds: Rect | undefined;
  if (cmd.label) {
    // The label sits at the tail, so it names what the arrow comes from.
    const tail = { x: from.x - 2, y: from.y - 2, width: 4, height: 4 };
    labelBounds = buildLabel(cmd.id, cmd.label, tail, ctx, g, TIMING.arrowShaftMs * 0.6, from);
  }
  return { g, shapeBounds, labelBounds, drawMs: ctx.reducedMotion ? 0 : total };
}

function buildPointerAt(cmd: OverlayDrawCommand, at: Pt, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const shape = svg('g', { class: 'shape pointer' }, g);
  const color = inkColor(cmd.ink);
  const ring = svg('circle', { class: 'ring', r: LOOK.pointerRingPt / 2, fill: color, 'fill-opacity': 0.08, stroke: color, 'stroke-opacity': 0.25, 'stroke-width': 3 }, shape);
  svg('circle', { class: 'dot-shadow', r: LOOK.pointerDotPt / 2 + 1.5, cy: 1, fill: INK.pill, 'fill-opacity': 0.22 }, shape);
  svg('circle', { class: 'dot', r: LOOK.pointerDotPt / 2, fill: color, stroke: '#FFFFFF', 'stroke-width': 1.5 }, shape);
  const place = (p: Pt) => shape.setAttribute('transform', `translate(${p.x} ${p.y})`);
  const prev = ctx.lastPointerAt();
  const from = prev ?? pointerEntry(at, ctx.screen);
  const d = Math.hypot(at.x - from.x, at.y - from.y);
  const glideMs = ctx.reducedMotion ? 0 : pointerGlideMs(d);
  const control = pointerGlideControl(from, at);
  if (glideMs > 0) {
    place(from);
    if (!prev) {
      shape.setAttribute('opacity', '0');
      fadeIn(cmd.id, shape, 160);
    }
    tween(cmd.id, { duration: glideMs, easing: easeOutDraw, drawOn: true, apply: (k) => place(quadPoint(from, control, at, k)) });
    tween(cmd.id, {
      delay: glideMs,
      duration: TIMING.pulseMs,
      easing: linear,
      apply: (k) => {
        const s = pulseScale(k);
        ring.setAttribute('transform', `scale(${s})`);
        ring.setAttribute('stroke-opacity', String(0.25 + 0.15 * (s - 1) / 0.35));
      },
    });
  } else {
    place(at);
    shape.setAttribute('opacity', '0');
    fadeIn(cmd.id, shape, TIMING.reducedMotionFadeMs);
  }
  const r = LOOK.pointerRingPt / 2 + 2;
  return { g, shapeBounds: { x: at.x - r, y: at.y - r, width: 2 * r, height: 2 * r }, drawMs: glideMs, pointerAt: at };
}

function buildPath(cmd: Extract<OverlayDrawCommand, { kind: 'path' }>, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const local = cmd.points.map((p) => globalToOverlayLocal(p, ctx.origin));
  const pts = catmullRomResample(local);
  const shape = svg('g', { class: 'shape path' }, g);
  const paths = strokeStack(shape, smoothPath(pts), inkColor(cmd.ink), strokeWidth(cmd));
  const ms = pathDrawMs(polylineLength(pts));
  drawOn(cmd.id, paths, ms, ctx, 0, easeInOut);
  const shapeBounds = inflate(boundsOf(pts), strokeWidth(cmd) / 2 + 2);
  let labelBounds: Rect | undefined;
  if (cmd.label) {
    const end = pts[pts.length - 1]!;
    labelBounds = buildLabel(cmd.id, cmd.label, { x: end.x - 2, y: end.y - 2, width: 4, height: 4 }, ctx, g, ms * 0.8, end);
  }
  return { g, shapeBounds, labelBounds, drawMs: ctx.reducedMotion ? 0 : ms };
}

function buildLabelMark(cmd: Extract<OverlayDrawCommand, { kind: 'label' }>, ctx: MarkContext, g: SVGGElement): BuiltMark {
  const a = globalToOverlayLocal(cmd.anchor, ctx.origin);
  const shape = svg('g', { class: 'shape anchor' }, g);
  svg('circle', { cx: a.x, cy: a.y, r: 4, fill: '#FFFFFF', 'fill-opacity': 0.9 }, shape);
  svg('circle', { cx: a.x, cy: a.y, r: 2.5, fill: inkColor(cmd.ink) }, shape);
  const anchorRect = { x: a.x - 4, y: a.y - 4, width: 8, height: 8 };
  const labelBounds = buildLabel(cmd.id, cmd.text, anchorRect, ctx, g, 0, a);
  if (!ctx.reducedMotion) { shape.setAttribute('opacity', '0'); fadeIn(cmd.id, shape, TIMING.labelFadeMs); }
  return { g, shapeBounds: anchorRect, labelBounds, drawMs: ctx.reducedMotion ? 0 : TIMING.labelFadeMs };
}

/** Builds and animates one mark into ctx.layer. */
export function buildMark(cmd: OverlayDrawCommand, ctx: MarkContext): BuiltMark {
  const g = svg('g', {
    class: `mark kind-${cmd.kind} ${cmd.precision}`,
    'data-command-id': cmd.id,
    'data-kind': cmd.kind,
    'data-precision': cmd.precision,
    'data-epoch': cmd.turnEpoch,
    'data-ink': cmd.ink,
  }, ctx.layer);
  if (cmd.precision === 'coarse') {
    const local = (() => {
      switch (cmd.kind) {
        case 'circle': case 'spotlight': return globalRectToOverlayLocal(cmd.rect, ctx.origin);
        case 'highlight': return boundsOf(cmd.rects.flatMap((r) => [{ x: r.x, y: r.y }, { x: r.x + r.width, y: r.y + r.height }]).map((p) => globalToOverlayLocal(p, ctx.origin)));
        case 'arrow': { const t = globalToOverlayLocal(cmd.to, ctx.origin); return { x: t.x, y: t.y, width: 0, height: 0 }; }
        case 'pointer': { const t = globalToOverlayLocal(cmd.at, ctx.origin); return { x: t.x, y: t.y, width: 0, height: 0 }; }
        case 'path': return boundsOf(cmd.points.map((p) => globalToOverlayLocal(p, ctx.origin)));
        case 'label': { const t = globalToOverlayLocal(cmd.anchor, ctx.origin); return { x: t.x, y: t.y, width: 0, height: 0 }; }
      }
    })();
    return buildCoarse(cmd, local, ctx, g);
  }
  switch (cmd.kind) {
    case 'circle': return buildCircle(cmd, ctx, g);
    case 'highlight':
    case 'spotlight': return buildHighlight(cmd, ctx, g);
    case 'arrow': return buildArrow(cmd, ctx, g);
    case 'pointer': return buildPointerAt(cmd, globalToOverlayLocal(cmd.at, ctx.origin), ctx, g);
    case 'path': return buildPath(cmd, ctx, g);
    case 'label': return buildLabelMark(cmd, ctx, g);
  }
}
