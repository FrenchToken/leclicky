import { describe, expect, it } from 'vitest';
import {
  LOOK,
  arrowGeometry,
  catmullRomResample,
  cubicBezier,
  dist,
  ellipseRing,
  haloFor,
  highlightBands,
  intersects,
  pathDrawMs,
  placeLabel,
  pointerGlideMs,
  pulseScale,
  ringContainsRect,
  truncateLabel,
} from '../../../src/overlay/geometry';
import { MAX_MARKS, marksFromOlderTurns, overlayMessagesForPhase, planEviction } from '../../../src/overlay/policy';

const screen = { x: 0, y: 0, width: 1728, height: 1117 };

describe('ellipseRing', () => {
  it('is deterministic for an id and differs between ids', () => {
    const r = { x: 100, y: 100, width: 120, height: 40 };
    const a = ellipseRing(r, 'cmd_a');
    expect(ellipseRing(r, 'cmd_a').points).toEqual(a.points);
    expect(ellipseRing(r, 'cmd_b').points).not.toEqual(a.points);
  });

  it('tilts −8° ± 4°, starts at −110°, runs 1.08 turns', () => {
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
      const ring = ellipseRing({ x: 0, y: 0, width: 80, height: 30 }, id);
      expect(ring.tiltDeg).toBeGreaterThanOrEqual(-12);
      expect(ring.tiltDeg).toBeLessThanOrEqual(-4);
      expect(ring.startDeg).toBe(-110);
      expect(ring.turns).toBeCloseTo(1.08);
    }
  });

  it('contains the target rect (wide button, tall box, tiny icon) with ≥ 8 pt padding', () => {
    const rects = [
      { x: 200, y: 300, width: 160, height: 44 },
      { x: 50, y: 50, width: 60, height: 300 },
      { x: 10, y: 10, width: 6, height: 6 },
    ];
    for (const r of rects) {
      const ring = ellipseRing(r, `id-${r.width}`);
      expect(ringContainsRect(ring, r)).toBe(true);
      expect(ring.rx).toBeGreaterThanOrEqual(r.width / 2 + LOOK.circlePaddingPt - 0.01);
      expect(ring.ry).toBeGreaterThanOrEqual(r.height / 2 + LOOK.circlePaddingPt - 0.01);
    }
  });

  it('is at least 28×28 pt', () => {
    const ring = ellipseRing({ x: 0, y: 0, width: 2, height: 2 }, 'tiny');
    expect(2 * ring.rx).toBeGreaterThanOrEqual(LOOK.circleMinPt);
    expect(2 * ring.ry).toBeGreaterThanOrEqual(LOOK.circleMinPt);
  });

  it('draws in 140–220 ms', () => {
    expect(ellipseRing({ x: 0, y: 0, width: 4, height: 4 }, 's').drawMs).toBeGreaterThanOrEqual(140);
    expect(ellipseRing({ x: 0, y: 0, width: 2000, height: 900 }, 'l').drawMs).toBeLessThanOrEqual(220);
  });
});

describe('arrowGeometry', () => {
  it('stops 6 pt before the target, with two 14 pt head strokes at ±26°', () => {
    const from = { x: 100, y: 400 }, to = { x: 500, y: 200 };
    const g = arrowGeometry(from, to);
    if (g.kind !== 'arrow') throw new Error('expected arrow');
    expect(dist(g.end, to)).toBeCloseTo(6, 5);
    for (const tip of g.headTips) expect(dist(tip, g.end)).toBeCloseTo(14, 5);
    // angle between the two head strokes = 52°
    const v1 = { x: g.headTips[0].x - g.end.x, y: g.headTips[0].y - g.end.y };
    const v2 = { x: g.headTips[1].x - g.end.x, y: g.headTips[1].y - g.end.y };
    const ang = Math.acos((v1.x * v2.x + v1.y * v2.y) / (14 * 14)) * (180 / Math.PI);
    expect(ang).toBeCloseTo(52, 3);
  });

  it('sags 12 % of its length (quadratic peak = half the control offset)', () => {
    const g = arrowGeometry({ x: 0, y: 0 }, { x: 400, y: 0 });
    if (g.kind !== 'arrow') throw new Error('expected arrow');
    const mid = { x: (g.start.x + g.end.x) / 2, y: (g.start.y + g.end.y) / 2 };
    const peak = { x: 0.25 * g.start.x + 0.5 * g.control.x + 0.25 * g.end.x, y: 0.25 * g.start.y + 0.5 * g.control.y + 0.25 * g.end.y };
    expect(dist(peak, mid)).toBeCloseTo(0.12 * 400, 5);
    expect(peak.y).toBeLessThan(0); // bows upward on screen
  });

  it('becomes a pointer under 48 pt', () => {
    expect(arrowGeometry({ x: 0, y: 0 }, { x: 30, y: 30 })).toEqual({ kind: 'pointer', at: { x: 30, y: 30 } });
  });
});

describe('highlightBands', () => {
  it('pads each line by 2 pt, caps at 6 lines and staggers 18 ms', () => {
    const rects = Array.from({ length: 8 }, (_, i) => ({ x: 10, y: 10 + i * 20, width: 200, height: 16 }));
    const bands = highlightBands(rects, 'h');
    expect(bands).toHaveLength(6);
    expect(bands[0]!.rect).toEqual({ x: 8, y: 8, width: 204, height: 20 });
    expect(bands.map((b) => b.delayMs)).toEqual([0, 18, 36, 54, 72, 90]);
    expect(bands[0]!.underline.y1).toBeGreaterThan(bands[0]!.rect.y + bands[0]!.rect.height);
  });
});

describe('label placement', () => {
  const size = { width: 120, height: 31 };
  it('goes above-right of the target by default', () => {
    const t = { x: 400, y: 400, width: 100, height: 40 };
    const p = placeLabel(t, size, [], screen);
    expect(p.side).toBe('above-right');
    expect(p.rect.y + p.rect.height).toBeLessThanOrEqual(t.y);
    expect(intersects(p.rect, t)).toBe(false);
  });

  it('never covers the target or another mark, and keeps 8 pt from the screen edges', () => {
    const t = { x: 1650, y: 5, width: 60, height: 30 }; // top-right corner
    const obstacle = { x: 1500, y: 40, width: 120, height: 60 };
    const p = placeLabel(t, size, [obstacle], screen);
    expect(intersects(p.rect, t)).toBe(false);
    expect(intersects(p.rect, obstacle)).toBe(false);
    expect(p.rect.x).toBeGreaterThanOrEqual(8);
    expect(p.rect.y).toBeGreaterThanOrEqual(8);
    expect(p.rect.x + p.rect.width).toBeLessThanOrEqual(screen.width - 8);
    expect(p.overlaps).toBe(0);
  });

  it('joins pill and target with a leader', () => {
    const t = { x: 400, y: 400, width: 100, height: 40 };
    const p = placeLabel(t, size, [], screen);
    expect(p.leader.to.y).toBe(t.y);
    expect(p.leader.from.y).toBe(p.rect.y + p.rect.height);
  });

  it('truncates to 28 characters', () => {
    expect(truncateLabel('a'.repeat(40))).toHaveLength(28);
    expect(truncateLabel('  short   label ')).toBe('short label');
  });
});

describe('motion helpers', () => {
  it('pointer glide = clamp(90 + 0.15 d, 100, 180)', () => {
    expect(pointerGlideMs(0)).toBe(100);
    expect(pointerGlideMs(400)).toBe(150);
    expect(pointerGlideMs(5000)).toBe(180);
  });
  it('pulse goes 1 → 1.35 → 1 twice', () => {
    expect(pulseScale(0)).toBeCloseTo(1);
    expect(pulseScale(0.25)).toBeCloseTo(1.35);
    expect(pulseScale(0.5)).toBeCloseTo(1, 5);
    expect(pulseScale(0.75)).toBeCloseTo(1.35);
  });
  it('path draws at 600 pt/s, max 1.5 s', () => {
    expect(pathDrawMs(300)).toBe(500);
    expect(pathDrawMs(6000)).toBe(1500);
  });
  it('catmull-rom resample spaces points ~4 pt apart and passes through the ends', () => {
    const pts = catmullRomResample([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }]);
    expect(pts[0]).toEqual({ x: 0, y: 0 });
    expect(dist(pts[pts.length - 1]!, { x: 100, y: 100 })).toBeLessThan(0.6);
    for (let i = 1; i < pts.length - 1; i++) expect(dist(pts[i - 1]!, pts[i]!)).toBeCloseTo(4, 0);
  });
  it('coarse halo radius is ≥ 28 pt', () => {
    expect(haloFor({ x: 0, y: 0, width: 0, height: 0 }).r).toBe(28);
    expect(haloFor({ x: 0, y: 0, width: 300, height: 400 }).r).toBe(258);
  });
  it('draw-on easing is cubic-bezier(0.22,1,0.36,1)', () => {
    const e = cubicBezier(0.22, 1, 0.36, 1);
    expect(e(0)).toBe(0);
    expect(e(1)).toBe(1);
    expect(e(0.5)).toBeGreaterThan(0.85); // strong ease-out
  });
});

describe('lifecycle policy', () => {
  it('a 4th mark evicts the oldest', () => {
    expect(planEviction(['a', 'b', 'c'], ['d'])).toEqual({ evict: ['a'], dropIncoming: [] });
    expect(planEviction(['a', 'b'], ['c'])).toEqual({ evict: [], dropIncoming: [] });
    expect(planEviction(['a'], ['b', 'c', 'd', 'e'], MAX_MARKS)).toEqual({ evict: ['a'], dropIncoming: ['b'] });
  });
  it('a new turn clears marks of older turns', () => {
    const live = [{ id: 'a', epoch: 1, order: 0 }, { id: 'b', epoch: 2, order: 1 }];
    expect(marksFromOlderTurns(live, 2)).toEqual(['a']);
  });
  it('maps phases to overlay messages (D9, D11)', () => {
    expect(overlayMessagesForPhase('speaking', 'idle')).toEqual(['linger-start']);
    expect(overlayMessagesForPhase('thinking', 'error')).toEqual(['linger-start']);
    expect(overlayMessagesForPhase('speaking', 'listening')).toEqual(['dim', 'linger-pause']);
    expect(overlayMessagesForPhase('listening', 'thinking')).toEqual(['undim', 'linger-pause']);
    expect(overlayMessagesForPhase('idle', 'idle')).toEqual([]);
  });
});
