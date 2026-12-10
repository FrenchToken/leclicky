/**
 * Semantic Lasso (`pixel -> obsId[]` in 0 ms)
 *
 * Deterministic client-side geometry resolver that maps a freehand lasso stroke
 * or click onto structured observation IDs (`data-obs-id`) in charts, grids,
 * and interactive figures — without relying on slow VLM screenshot parsing.
 */

export interface LassoPoint {
  x: number;
  y: number;
}

export interface LassoRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SemanticObsTarget {
  obsId: string;
  key?: string;
  label?: string;
  series?: string;
  dataVersion?: string;
  rect: LassoRect;
  meta?: Record<string, string | number>;
}

export interface SemanticLassoResult {
  obsIds: string[];
  targets: SemanticObsTarget[];
  dataVersion: string | null;
  series: string | null;
  bounds: LassoRect | null;
  elapsedMs: number;
}

/** Standard ray-casting point-in-polygon check. */
export function pointInPolygon(pt: LassoPoint, polygon: readonly LassoPoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointInRect(pt: LassoPoint, rect: LassoRect): boolean {
  return pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom;
}

function orientation(a: LassoPoint, b: LassoPoint, c: LassoPoint): number {
  const val = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
  if (Math.abs(val) < 1e-9) return 0;
  return val > 0 ? 1 : 2;
}

function onSegment(a: LassoPoint, b: LassoPoint, c: LassoPoint): boolean {
  return (
    b.x <= Math.max(a.x, c.x) + 1e-6 &&
    b.x >= Math.min(a.x, c.x) - 1e-6 &&
    b.y <= Math.max(a.y, c.y) + 1e-6 &&
    b.y >= Math.min(a.y, c.y) - 1e-6
  );
}

function segmentsIntersect(p1: LassoPoint, q1: LassoPoint, p2: LassoPoint, q2: LassoPoint): boolean {
  const o1 = orientation(p1, q1, p2);
  const o2 = orientation(p1, q1, q2);
  const o3 = orientation(p2, q2, p1);
  const o4 = orientation(p2, q2, q1);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function segmentIntersectsRect(a: LassoPoint, b: LassoPoint, r: LassoRect): boolean {
  if (pointInRect(a, r) || pointInRect(b, r)) return true;
  const tl: LassoPoint = { x: r.left, y: r.top };
  const tr: LassoPoint = { x: r.right, y: r.top };
  const br: LassoPoint = { x: r.right, y: r.bottom };
  const bl: LassoPoint = { x: r.left, y: r.bottom };
  return (
    segmentsIntersect(a, b, tl, tr) ||
    segmentsIntersect(a, b, tr, br) ||
    segmentsIntersect(a, b, br, bl) ||
    segmentsIntersect(a, b, bl, tl)
  );
}

export function lassoBounds(points: readonly LassoPoint[]): LassoRect | null {
  if (points.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const p of points) {
    if (p.x < left) left = p.x;
    if (p.y < top) top = p.y;
    if (p.x > right) right = p.x;
    if (p.y > bottom) bottom = p.y;
  }
  return { left, top, right, bottom };
}

/**
 * Pure geometric hit-test: resolves every target whose center is enclosed by
 * the lasso polygon OR whose bounding box is touched/crossed by the stroke.
 * Preserves input order and deduplicates by `obsId`.
 */
export function resolveSemanticBoxHits(
  points: readonly LassoPoint[],
  targets: readonly SemanticObsTarget[],
): SemanticLassoResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const bounds = lassoBounds(points);
  if (!bounds || targets.length === 0) {
    return {
      obsIds: [],
      targets: [],
      dataVersion: null,
      series: null,
      bounds,
      elapsedMs: 0,
    };
  }

  const seen = new Set<string>();
  const matched: SemanticObsTarget[] = [];

  for (const target of targets) {
    if (!target.obsId || seen.has(target.obsId)) continue;
    const r = target.rect;
    // Fast bbox reject
    const overlapsBounds =
      r.right >= bounds.left &&
      r.left <= bounds.right &&
      r.bottom >= bounds.top &&
      r.top <= bounds.bottom;
    if (!overlapsBounds) continue;

    const center: LassoPoint = {
      x: (r.left + r.right) / 2,
      y: (r.top + r.bottom) / 2,
    };

    let hit = false;
    if (points.length === 1) {
      hit = pointInRect(points[0], r);
    } else {
      if (points.length >= 3 && pointInPolygon(center, points)) {
        hit = true;
      }
      if (!hit) {
        for (let i = 0; i < points.length; i++) {
          if (pointInRect(points[i], r)) {
            hit = true;
            break;
          }
          if (i > 0 && segmentIntersectsRect(points[i - 1], points[i], r)) {
            hit = true;
            break;
          }
        }
      }
    }

    if (hit) {
      seen.add(target.obsId);
      matched.push(target);
    }
  }

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    obsIds: matched.map((m) => m.obsId),
    targets: matched,
    dataVersion: matched.find((m) => m.dataVersion)?.dataVersion ?? null,
    series: matched.find((m) => m.series)?.series ?? null,
    bounds,
    elapsedMs: Math.max(0, Math.round((t1 - t0) * 100) / 100),
  };
}

/**
 * Extracts `[data-obs-id]` targets from any DOM root (chart SVG, figure grid,
 * or BoardCanvas document) in coordinates relative to `stageEl`.
 */
export function collectSemanticDomTargets(
  stageEl: Element,
  selector = '[data-obs-id]',
): SemanticObsTarget[] {
  const stageRect = stageEl.getBoundingClientRect();
  const rootDataVersion = stageEl.getAttribute('data-data-version') || undefined;
  const rootSeries = stageEl.getAttribute('data-obs-series') || undefined;
  const nodes = stageEl.querySelectorAll(selector);
  const out: SemanticObsTarget[] = [];

  nodes.forEach((node) => {
    const obsId = node.getAttribute('data-obs-id')?.trim();
    if (!obsId) return;
    const r = node.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return;
    let meta: Record<string, string | number> | undefined;
    const rawMeta = node.getAttribute('data-obs-meta');
    if (rawMeta) {
      try {
        const parsed = JSON.parse(rawMeta);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = parsed as Record<string, string | number>;
        }
      } catch {
        // Ignore malformed metadata
      }
    }
    out.push({
      obsId,
      key: node.getAttribute('data-obs-key') || undefined,
      label: node.getAttribute('data-obs-label') || node.getAttribute('aria-label') || undefined,
      series: node.getAttribute('data-obs-series') || rootSeries,
      dataVersion: node.getAttribute('data-data-version') || rootDataVersion,
      rect: {
        left: r.left - stageRect.left,
        top: r.top - stageRect.top,
        right: r.right - stageRect.left,
        bottom: r.bottom - stageRect.top,
      },
      meta,
    });
  });

  return out;
}

/**
 * Convenience DOM hit-tester: resolves freehand lasso points in `stageEl` local
 * coordinates straight into `obsId[]` in 0 ms.
 */
export function resolveSemanticDomHits(
  points: readonly LassoPoint[],
  stageEl: Element,
  selector = '[data-obs-id]',
): SemanticLassoResult {
  return resolveSemanticBoxHits(points, collectSemanticDomTargets(stageEl, selector));
}
