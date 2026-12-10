// Pure geometry for the overlay marks (SPEC §F.1, D11). No DOM: unit-tested in tests/unit/overlay.
// All inputs and outputs are in OverlayLocal points (DIP) unless a name says otherwise.
import type { GlobalPoint as Pt, GlobalRect as Rect } from '../shared/contracts.js';
import { seededRandom } from '../shared/seeded-random.js';

export const INK = {
  tutor: '#E8590C', // Ember
  user: '#1971C2', // Tide
  marker: '#FFD43B',
  pill: '#14161A',
} as const;

export const LOOK = {
  strokePt: 3,
  strongStrokePt: 4.5,
  casingExtraPt: 3, // casing = ink width + 3 pt (1.5 each side)
  shadowExtraPt: 2, // 1 pt dark shadow outside the casing
  circlePaddingPt: 8,
  circleMinPt: 28,
  arrowMinLengthPt: 48,
  arrowGapPt: 6,
  arrowHeadPt: 14,
  arrowHeadDeg: 26,
  arrowSag: 0.12,
  highlightPadPt: 2,
  highlightRadiusPt: 3,
  highlightJitterPt: 1,
  highlightMaxLines: 6,
  pointerDotPt: 12,
  pointerRingPt: 36,
  labelMaxChars: 28,
  labelEdgePt: 8,
  labelGapPt: 8,
  labelPadX: 10,
  labelPadY: 6,
  labelFontPt: 15,
  haloMinRadiusPt: 28,
  pathSpacingPt: 4,
} as const;

export const TIMING = {
  circleMinMs: 140,
  circleMaxMs: 220,
  arrowShaftMs: 142,
  arrowHeadMs: 68,
  highlightLineMs: 160,
  highlightStaggerMs: 18,
  pulseMs: 900,
  labelFadeMs: 140,
  labelRisePt: 4,
  pathPtPerSec: 600,
  pathMaxMs: 1500,
  coarseFadeMs: 200,
  evictFadeMs: 200,
  lingerMs: 2500,
  lingerFadeMs: 600,
  finishDrawingMs: 100, // ≤ 120 ms (D9); 20 ms of headroom for one frame
  dimOpacity: 0.45,
  dimMs: 180,
  reducedMotionFadeMs: 150,
} as const;

// ── small vector helpers ───────────────────────────────────
export const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
export const scale = (a: Pt, k: number): Pt => ({ x: a.x * k, y: a.y * k });
export const len = (a: Pt): number => Math.hypot(a.x, a.y);
export const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
export const norm = (a: Pt): Pt => {
  const l = len(a);
  return l === 0 ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l };
};
export const rotate = (a: Pt, rad: number): Pt => ({
  x: a.x * Math.cos(rad) - a.y * Math.sin(rad),
  y: a.x * Math.sin(rad) + a.y * Math.cos(rad),
});
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const deg = (d: number): number => (d * Math.PI) / 180;
const r1 = (v: number): number => Math.round(v * 10) / 10;

export function inflate(r: Rect, d: number): Rect {
  return { x: r.x - d, y: r.y - d, width: r.width + 2 * d, height: r.height + 2 * d };
}
export function center(r: Rect): Pt {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}
export function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}
export function containsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}
export function boundsOf(points: Pt[]): Rect {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
export function polylineLength(points: Pt[]): number {
  let l = 0;
  for (let i = 1; i < points.length; i++) l += dist(points[i - 1]!, points[i]!);
  return l;
}

// ── easing ─────────────────────────────────────────────────
/** CSS cubic-bezier(x1,y1,x2,y2) as a function of time fraction t ∈ [0,1]. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const bx = (u: number) => 3 * x1 * u * (1 - u) ** 2 + 3 * x2 * u * u * (1 - u) + u ** 3;
  const by = (u: number) => 3 * y1 * u * (1 - u) ** 2 + 3 * y2 * u * u * (1 - u) + u ** 3;
  return (t: number) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let lo = 0, hi = 1, u = t;
    for (let i = 0; i < 24; i++) {
      u = (lo + hi) / 2;
      if (bx(u) < t) lo = u;
      else hi = u;
    }
    return by(u);
  };
}
/** D11 draw-on easing. */
export const easeOutDraw = cubicBezier(0.22, 1, 0.36, 1);
export const easeInOut = cubicBezier(0.45, 0, 0.55, 1);
export const linear = (t: number): number => clamp(t, 0, 1);

// ── SVG path builders ──────────────────────────────────────
export function polylinePath(points: Pt[]): string {
  return points.map((p, i) => `${i ? 'L' : 'M'}${r1(p.x)} ${r1(p.y)}`).join('');
}

/**
 * Smooth path through the points: Catmull-Rom (uniform, tension 0.5 → the classic 1/6 factor)
 * converted to cubic Béziers.
 */
export function smoothPath(points: Pt[], tension = 0.5): string {
  if (points.length === 0) return '';
  if (points.length < 3) return polylinePath(points);
  const k = tension / 3; // 0.5 → 1/6
  let d = `M${r1(points[0]!.x)} ${r1(points[0]!.y)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[i + 2] ?? p2;
    const c1 = { x: p1.x + (p2.x - p0.x) * k, y: p1.y + (p2.y - p0.y) * k };
    const c2 = { x: p2.x - (p3.x - p1.x) * k, y: p2.y - (p3.y - p1.y) * k };
    d += `C${r1(c1.x)} ${r1(c1.y)} ${r1(c2.x)} ${r1(c2.y)} ${r1(p2.x)} ${r1(p2.y)}`;
  }
  return d;
}

/** Point on a uniform Catmull-Rom segment p1→p2 at u ∈ [0,1] (tension 0.5). */
function catmullRomPoint(p0: Pt, p1: Pt, p2: Pt, p3: Pt, u: number): Pt {
  const u2 = u * u, u3 = u2 * u;
  const f = (a: number, b: number, c: number, d: number) =>
    0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
  return { x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) };
}

/** Catmull-Rom spline through `points`, resampled at an even arc-length spacing (default 4 pt). */
export function catmullRomResample(points: Pt[], spacing: number = LOOK.pathSpacingPt): Pt[] {
  if (points.length < 2) return points.slice();
  // Dense sampling first, then even arc-length resampling.
  const dense: Pt[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[i + 2] ?? p2;
    const steps = Math.max(4, Math.ceil(dist(p1, p2) / 1.5));
    for (let s = 0; s < steps; s++) dense.push(catmullRomPoint(p0, p1, p2, p3, s / steps));
  }
  dense.push(points[points.length - 1]!);
  const out: Pt[] = [dense[0]!];
  let carried = 0;
  for (let i = 1; i < dense.length; i++) {
    let a = dense[i - 1]!;
    const b = dense[i]!;
    let seg = dist(a, b);
    while (carried + seg >= spacing) {
      const t = (spacing - carried) / seg;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      out.push(p);
      a = p;
      seg = dist(a, b);
      carried = 0;
    }
    carried += seg;
  }
  const last = dense[dense.length - 1]!;
  if (dist(out[out.length - 1]!, last) > 0.5) out.push(last);
  return out;
}

export function pathDrawMs(lengthPt: number): number {
  return Math.min(TIMING.pathMaxMs, Math.max(120, (lengthPt / TIMING.pathPtPerSec) * 1000));
}

// ── circle (hand-drawn ellipse) ────────────────────────────
export interface EllipseRing {
  points: Pt[];
  cx: number; cy: number; rx: number; ry: number;
  tiltDeg: number;
  startDeg: number;
  turns: number;
  perimeter: number;
  drawMs: number;
}

/**
 * Ellipse around `rect` + 8 pt padding (min 28×28), tilted −8° ± 4°, starting at −110° and running
 * 1.08 turns so the end overshoots the start. Radius noise ±2.5 % on two low harmonics. Seeded.
 * The radii grow until the target rect's corners sit inside the noisy ring, so ink never crosses it.
 */
export function ellipseRing(rect: Rect, seed: string): EllipseRing {
  const rnd = seededRandom(seed);
  const tiltDeg = rnd.jitter(-8, 4);
  const tilt = deg(tiltDeg);
  const startDeg = -110;
  const turns = 1.08;
  const pad = LOOK.circlePaddingPt;
  const hw = rect.width / 2;
  const hh = rect.height / 2;
  let rx = Math.max(hw + pad, LOOK.circleMinPt / 2);
  let ry = Math.max(hh + pad, LOOK.circleMinPt / 2);
  // Corner containment in the tilted frame (noise is ≤ 2.5 %, keep corners ≤ 0.93 of the radius).
  let s = 0;
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
    const x = sx * hw, y = sy * hh;
    const xr = x * Math.cos(-tilt) - y * Math.sin(-tilt);
    const yr = x * Math.sin(-tilt) + y * Math.cos(-tilt);
    s = Math.max(s, Math.hypot(xr / rx, yr / ry));
  }
  const limit = 0.93;
  if (s > limit) { rx *= s / limit; ry *= s / limit; }
  const a1 = rnd.range(0.009, 0.014);
  const a2 = 0.025 - a1;
  const ph1 = rnd.range(0, Math.PI * 2);
  const ph2 = rnd.range(0, Math.PI * 2);
  const c = center(rect);
  const cx = c.x + rnd.jitter(0, 1.2);
  const cy = c.y + rnd.jitter(0, 1.2);
  const totalDeg = 360 * turns;
  const n = Math.ceil(totalDeg / 4);
  const points: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n; // progress 0..1 along the stroke
    const th = deg(startDeg + t * totalDeg);
    // The overshoot drifts ~4 % outward so the tail passes outside the start, like a pen.
    const drift = 1 + 0.04 * Math.max(0, (t - 0.78) / 0.22);
    const noise = 1 + a1 * Math.sin(2 * th + ph1) + a2 * Math.sin(3 * th + ph2);
    const ex = rx * noise * drift * Math.cos(th);
    const ey = ry * noise * drift * Math.sin(th);
    points.push({ x: cx + ex * Math.cos(tilt) - ey * Math.sin(tilt), y: cy + ex * Math.sin(tilt) + ey * Math.cos(tilt) });
  }
  const perimeter = polylineLength(points);
  const drawMs = clamp(TIMING.circleMinMs + perimeter * 0.1, TIMING.circleMinMs, TIMING.circleMaxMs);
  return { points, cx, cy, rx, ry, tiltDeg, startDeg, turns, perimeter, drawMs };
}

/** True when every corner of `rect` lies strictly inside the ring polygon (first full turn). */
export function ringContainsRect(ring: EllipseRing, rect: Rect): boolean {
  const oneTurn = ring.points.slice(0, Math.ceil(ring.points.length / ring.turns));
  const corners = [
    { x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y },
    { x: rect.x, y: rect.y + rect.height }, { x: rect.x + rect.width, y: rect.y + rect.height },
  ];
  return corners.every((p) => pointInPolygon(p, oneTurn));
}

export function pointInPolygon(p: Pt, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// ── arrow ──────────────────────────────────────────────────
export type ArrowGeometry =
  | {
      kind: 'arrow';
      start: Pt; control: Pt; end: Pt;
      shaft: string; heads: [string, string];
      headTips: [Pt, Pt];
      length: number;
    }
  | { kind: 'pointer'; at: Pt };

/** Quadratic arrow; sag 12 % of length, stops 6 pt before `to`; open head 2 × 14 pt at ±26°. */
export function arrowGeometry(from: Pt, to: Pt): ArrowGeometry {
  const L = dist(from, to);
  if (L < LOOK.arrowMinLengthPt) return { kind: 'pointer', at: to };
  const u = norm(sub(to, from));
  const end = sub(to, scale(u, LOOK.arrowGapPt));
  const mid = scale(add(from, end), 0.5);
  // Perpendicular, bowing upward (screen y < 0) so the arc reads like a natural throw; for a
  // vertical arrow, bow to the left.
  let n = { x: -u.y, y: u.x };
  if (n.y > 0.05 || (Math.abs(n.y) <= 0.05 && n.x > 0)) n = scale(n, -1);
  // For a quadratic, the peak deviation is half the control offset → offset = 2 × sag × length.
  const control = add(mid, scale(n, 2 * LOOK.arrowSag * L));
  const tangent = norm(sub(end, control));
  const back = scale(tangent, -LOOK.arrowHeadPt);
  const h1 = add(end, rotate(back, deg(LOOK.arrowHeadDeg)));
  const h2 = add(end, rotate(back, -deg(LOOK.arrowHeadDeg)));
  const shaft = `M${r1(from.x)} ${r1(from.y)}Q${r1(control.x)} ${r1(control.y)} ${r1(end.x)} ${r1(end.y)}`;
  const heads: [string, string] = [
    `M${r1(end.x)} ${r1(end.y)}L${r1(h1.x)} ${r1(h1.y)}`,
    `M${r1(end.x)} ${r1(end.y)}L${r1(h2.x)} ${r1(h2.y)}`,
  ];
  return { kind: 'arrow', start: from, control, end, shaft, heads, headTips: [h1, h2], length: L };
}

/** Point on the quadratic at t (for tests and label anchoring). */
export function quadPoint(a: Pt, c: Pt, b: Pt, t: number): Pt {
  const m = 1 - t;
  return { x: m * m * a.x + 2 * m * t * c.x + t * t * b.x, y: m * m * a.y + 2 * m * t * c.y + t * t * b.y };
}

// ── highlight (marker bands) ───────────────────────────────
export interface Band { rect: Rect; d: string; underline: { x1: number; y1: number; x2: number; y2: number }; delayMs: number }

/** One band per line rect + 2 pt, radius 3, corners jittered ±1 pt; max 6 lines; 40 ms stagger. */
export function highlightBands(rects: Rect[], seed: string): Band[] {
  const rnd = seededRandom(`${seed}:band`);
  return rects.slice(0, LOOK.highlightMaxLines).map((raw, i) => {
    const r = inflate(raw, LOOK.highlightPadPt);
    const j = () => rnd.jitter(0, LOOK.highlightJitterPt);
    const rad = Math.min(LOOK.highlightRadiusPt, r.height / 2, r.width / 2);
    const x0 = r.x + j(), y0 = r.y + j();
    const x1 = r.x + r.width + j(), y1 = r.y + j();
    const x2 = r.x + r.width + j(), y2 = r.y + r.height + j();
    const x3 = r.x + j(), y3 = r.y + r.height + j();
    const d =
      `M${r1(x0 + rad)} ${r1(y0)}L${r1(x1 - rad)} ${r1(y1)}Q${r1(x1)} ${r1(y1)} ${r1(x1)} ${r1(y1 + rad)}` +
      `L${r1(x2)} ${r1(y2 - rad)}Q${r1(x2)} ${r1(y2)} ${r1(x2 - rad)} ${r1(y2)}` +
      `L${r1(x3 + rad)} ${r1(y3)}Q${r1(x3)} ${r1(y3)} ${r1(x3)} ${r1(y3 - rad)}` +
      `L${r1(x0)} ${r1(y0 + rad)}Q${r1(x0)} ${r1(y0)} ${r1(x0 + rad)} ${r1(y0)}Z`;
    const uy = r.y + r.height + 1;
    return {
      rect: r,
      d,
      underline: { x1: r.x + 1, y1: uy + rnd.jitter(0, 0.6), x2: r.x + r.width - 1, y2: uy + rnd.jitter(0, 0.6) },
      delayMs: i * TIMING.highlightStaggerMs,
    };
  });
}

// ── pointer ────────────────────────────────────────────────
/** Glide duration: clamp(180 + 0.35 × distance, 240, 700) ms. */
export function pointerGlideMs(distancePt: number): number {
  return clamp(90 + 0.15 * distancePt, 100, 180);
}

/** A slight arc from `from` to `to` (control offset 12 % of the distance, bowing upward). */
export function pointerGlideControl(from: Pt, to: Pt): Pt {
  const d = dist(from, to);
  const mid = scale(add(from, to), 0.5);
  if (d === 0) return mid;
  const u = norm(sub(to, from));
  let n = { x: -u.y, y: u.x };
  if (n.y > 0) n = scale(n, -1);
  return add(mid, scale(n, 0.12 * d));
}

/** Where a first pointer enters from when there is no previous pointer: down-left of the target. */
export function pointerEntry(to: Pt, screen: Rect): Pt {
  const p = { x: to.x - 72, y: to.y + 54 };
  return { x: clamp(p.x, screen.x + 8, screen.x + screen.width - 8), y: clamp(p.y, screen.y + 8, screen.y + screen.height - 8) };
}

/** Ring scale at time fraction t ∈ [0,1] of the 900 ms pulse: 1.0 → 1.35 → 1.0, twice. */
export function pulseScale(t: number): number {
  const phase = (clamp(t, 0, 1) * 2) % 1;
  return 1 + 0.35 * Math.sin(Math.PI * phase);
}

// ── coarse halo ────────────────────────────────────────────
/** Dashed halo for precision 'coarse': centred on the geometry, radius ≥ 28 pt. */
export function haloFor(bounds: Rect): { cx: number; cy: number; r: number } {
  const c = center(bounds);
  const r = Math.max(LOOK.haloMinRadiusPt, Math.hypot(bounds.width, bounds.height) / 2 + LOOK.circlePaddingPt);
  return { cx: c.x, cy: c.y, r };
}

// ── label ──────────────────────────────────────────────────
export function truncateLabel(text: string, max: number = LOOK.labelMaxChars): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

export interface LabelPlacement {
  rect: Rect;
  side: 'above-right' | 'above-left' | 'right' | 'below-right' | 'below-left' | 'left' | 'above' | 'below';
  leader: { from: Pt; to: Pt };
  overlaps: number; // 0 when the placement is clean
}

function nearestPointOnRect(p: Pt, r: Rect): Pt {
  return { x: clamp(p.x, r.x, r.x + r.width), y: clamp(p.y, r.y, r.y + r.height) };
}

/**
 * Places a label pill of `size` near `target`: above-right first, never over the target or an
 * obstacle (other marks), 8 pt inside the screen edges. Falls back to the candidate with the least
 * overlap, clamped into the screen. The leader joins the closest points of pill and target.
 */
export function placeLabel(
  target: Rect,
  size: { width: number; height: number },
  obstacles: Rect[],
  screen: Rect,
  gap: number = LOOK.labelGapPt,
  edge: number = LOOK.labelEdgePt,
): LabelPlacement {
  const { width: w, height: h } = size;
  const T = target;
  // Near positions first; then the same sides pushed further out (crowded corners).
  const candidates: Array<{ side: LabelPlacement['side']; x: number; y: number }> = [];
  for (const extra of [0, h + gap, 2 * (h + gap)]) {
    const g = gap + extra;
    candidates.push(
      { side: 'above-right', x: T.x + T.width * 0.6, y: T.y - g - h },
      { side: 'above-left', x: T.x + T.width * 0.4 - w, y: T.y - g - h },
      { side: 'right', x: T.x + T.width + g, y: T.y + T.height / 2 - h / 2 },
      { side: 'below-right', x: T.x + T.width * 0.6, y: T.y + T.height + g },
      { side: 'below-left', x: T.x + T.width * 0.4 - w, y: T.y + T.height + g },
      { side: 'left', x: T.x - g - w, y: T.y + T.height / 2 - h / 2 },
      { side: 'above', x: T.x + T.width / 2 - w / 2, y: T.y - g - h },
      { side: 'below', x: T.x + T.width / 2 - w / 2, y: T.y + T.height + g },
    );
  }
  const inner: Rect = { x: screen.x + edge, y: screen.y + edge, width: screen.width - 2 * edge, height: screen.height - 2 * edge };
  const blockers = [inflate(T, 2), ...obstacles.map((o) => inflate(o, 2))];
  let best: { side: LabelPlacement['side']; rect: Rect; score: number } | null = null;
  for (const c of candidates) {
    // Slide horizontally into the screen first: a label shifted left still reads as "above-right".
    const rect: Rect = { x: clamp(c.x, inner.x, inner.x + inner.width - w), y: c.y, width: w, height: h };
    const offscreen = rect.y < inner.y || rect.y + h > inner.y + inner.height ? 1e9 : 0;
    const overlap = blockers.reduce((s, b) => s + overlapArea(rect, b), 0);
    const score = offscreen + overlap;
    if (score === 0) return finishPlacement(rect, c.side, T, 0);
    if (!best || score < best.score) best = { side: c.side, rect, score };
  }
  const b = best!;
  const rect: Rect = {
    x: clamp(b.rect.x, inner.x, inner.x + inner.width - w),
    y: clamp(b.rect.y, inner.y, inner.y + inner.height - h),
    width: w,
    height: h,
  };
  const overlaps = blockers.reduce((s, o) => s + overlapArea(rect, o), 0);
  return finishPlacement(rect, b.side, T, overlaps);
}

function finishPlacement(rect: Rect, side: LabelPlacement['side'], target: Rect, overlaps: number): LabelPlacement {
  const c = center(rect);
  const onTarget = nearestPointOnRect(c, target);
  const onPill = nearestPointOnRect(onTarget, rect);
  return { rect, side, leader: { from: onPill, to: onTarget }, overlaps };
}

/** Pill size for a measured text width (padding 6×10 pt, 15 pt text). */
export function pillSize(textWidth: number): { width: number; height: number } {
  return { width: Math.ceil(textWidth + 2 * LOOK.labelPadX), height: Math.ceil(LOOK.labelFontPt * 1.25 + 2 * LOOK.labelPadY) };
}

/** Rough text width estimate when no DOM is available (tests); the renderer measures for real. */
export function estimateTextWidth(text: string, fontPt: number = LOOK.labelFontPt): number {
  return text.length * fontPt * 0.56;
}
