import { describe, expect, it } from 'vitest';
import {
  pointInPolygon,
  resolveSemanticBoxHits,
  type SemanticObsTarget,
} from '../semantic-lasso.js';

const LTDV2_GRID: SemanticObsTarget[] = [
  {
    obsId: '20210102509111902',
    key: 'jan',
    label: 'Janvier',
    series: 'ltdv2-thermal',
    dataVersion: 'ltdv2_samples.json@v1',
    rect: { left: 0, top: 0, right: 160, bottom: 120 },
  },
  {
    obsId: '20210202601131515',
    key: 'feb',
    label: 'Février',
    series: 'ltdv2-thermal',
    dataVersion: 'ltdv2_samples.json@v1',
    rect: { left: 170, top: 0, right: 330, bottom: 120 },
  },
  {
    obsId: '20210400301012402',
    key: 'apr',
    label: '1er Avril',
    series: 'ltdv2-thermal',
    dataVersion: 'ltdv2_samples.json@v1',
    rect: { left: 0, top: 130, right: 160, bottom: 250 },
  },
  {
    obsId: '20210501208153915',
    key: 'may',
    label: 'Mai',
    series: 'ltdv2-thermal',
    dataVersion: 'ltdv2_samples.json@v1',
    rect: { left: 170, top: 130, right: 330, bottom: 250 },
  },
];

describe('semantic-lasso (pixel -> obsId[] in 0 ms)', () => {
  it('detects point inside polygon cleanly', () => {
    const square = [
      { x: 10, y: 10 },
      { x: 100, y: 10 },
      { x: 100, y: 100 },
      { x: 10, y: 100 },
    ];
    expect(pointInPolygon({ x: 50, y: 50 }, square)).toBe(true);
    expect(pointInPolygon({ x: 150, y: 50 }, square)).toBe(false);
  });

  it('resolves diagonal lasso across Feb + Apr to exact manifest obsIds', () => {
    const stroke = [
      { x: 250, y: 40 },
      { x: 220, y: 80 },
      { x: 165, y: 125 },
      { x: 100, y: 160 },
      { x: 60, y: 195 },
    ];
    const res = resolveSemanticBoxHits(stroke, LTDV2_GRID);
    expect(res.obsIds).toEqual(['20210202601131515', '20210400301012402']);
    expect(res.dataVersion).toBe('ltdv2_samples.json@v1');
    expect(res.series).toBe('ltdv2-thermal');
    expect(res.elapsedMs).toBeLessThan(20);
  });

  it('resolves single click point to exact target obsId', () => {
    const res = resolveSemanticBoxHits([{ x: 80, y: 190 }], LTDV2_GRID);
    expect(res.obsIds).toEqual(['20210400301012402']);
  });

  it('returns empty list when lasso misses all targets', () => {
    const res = resolveSemanticBoxHits(
      [{ x: 400, y: 400 }, { x: 450, y: 450 }],
      LTDV2_GRID,
    );
    expect(res.obsIds).toEqual([]);
  });
});
