import { describe, expect, it } from 'vitest';
import type { ContextSnapshot, GroundedTarget } from '../../../src/shared/contracts';
import { OverlayCommandSchema } from '../../../src/shared/schemas';
import { DefaultDrawingPlanner, computeTargetPrecision } from '../../../src/providers';

function makeSnapshot(): ContextSnapshot {
  return {
    snapshotId: 'snap_p',
    frameId: 'frame_p',
    capturedAtMs: 1000,
    mode: 'dom',
    overlayMarksVisible: 0,
    frame: {
      frameId: 'frame_p',
      displayId: 'disp_1',
      captureRectGlobalPt: { x: 0, y: 0, width: 1200, height: 800 },
      imageSizePx: { width: 2400, height: 1600 },
      scaleFactor: 2,
    },
  };
}

function makeTarget(overrides: Partial<GroundedTarget> = {}): GroundedTarget {
  return {
    label: 'Calculer',
    normBox: { x1: 100, y1: 100, x2: 200, y2: 180 },
    globalRect: { x: 120, y: 80, width: 120, height: 64 },
    source: 'dom',
    confidence: 0.95,
    ...overrides,
  };
}

describe('DefaultDrawingPlanner', () => {
  const planner = new DefaultDrawingPlanner({ now: () => 42_000 });
  const snap = makeSnapshot();

  it('applies the SPEC §H precision rule (dom/ax precise; vision/mock coarse when area > 25%)', () => {
    const bigDom = makeTarget({ source: 'dom', normBox: { x1: 0, y1: 0, x2: 800, y2: 800 } });
    const bigAx = makeTarget({ source: 'ax', normBox: { x1: 0, y1: 0, x2: 800, y2: 800 } });
    const smallVision = makeTarget({ source: 'vision', normBox: { x1: 100, y1: 100, x2: 300, y2: 300 } });
    const bigVision = makeTarget({ source: 'vision', normBox: { x1: 100, y1: 100, x2: 700, y2: 700 } });
    const bigMock = makeTarget({ source: 'mock', normBox: { x1: 0, y1: 0, x2: 600, y2: 600 } });

    expect(computeTargetPrecision(bigDom)).toBe('precise');
    expect(computeTargetPrecision(bigAx)).toBe('precise');
    expect(computeTargetPrecision(smallVision)).toBe('precise');
    expect(computeTargetPrecision(bigVision)).toBe('coarse');
    expect(computeTargetPrecision(bigMock)).toBe('coarse');
  });

  it('plans circle, highlight, point_at, draw_arrow, add_label, freehand, and targetless clear — all schema-valid', () => {
    const t1 = makeTarget({
      label: 'A',
      globalRect: { x: 100, y: 100, width: 100, height: 50 },
    });
    const t2 = makeTarget({
      label: 'B',
      globalRect: { x: 500, y: 300, width: 100, height: 50 },
    });

    const allCommands = [
      ...planner.plan({ epoch: 1, action: 'circle', targets: [t1], label: 'Button' }, snap),
      ...planner.plan({ epoch: 1, action: 'highlight', targets: [t1, t2] }, snap),
      ...planner.plan({ epoch: 1, action: 'point_at', targets: [t1] }, snap),
      ...planner.plan({ epoch: 1, action: 'draw_arrow', targets: [t1, t2] }, snap),
      ...planner.plan(
        {
          epoch: 1,
          action: 'add_label',
          targets: [t1],
          text: 'This label is deliberately longer than twenty-eight characters',
        },
        snap,
      ),
      ...planner.plan({ epoch: 1, action: 'freehand', targets: [t1, t2] }, snap),
      ...planner.plan({ epoch: 2, action: 'clear_marks', targets: [] }, snap),
    ];

    expect(allCommands.map((c) => c.kind)).toEqual([
      'circle',
      'highlight',
      'pointer',
      'arrow',
      'label',
      'path',
      'clear',
    ]);

    for (const cmd of allCommands) {
      expect(() => OverlayCommandSchema.parse(cmd)).not.toThrow();
    }

    const highlight = allCommands.find((c) => c.kind === 'highlight');
    expect(highlight?.kind === 'highlight' && highlight.ink).toBe('marker');
    expect(highlight?.kind === 'highlight' && highlight.rects).toHaveLength(2);

    const label = allCommands.find((c) => c.kind === 'label');
    expect(label?.kind === 'label' && label.text.length).toBeLessThanOrEqual(28);
    expect(label?.kind === 'label' && label.anchor.x).toBeGreaterThanOrEqual(8);
    expect(label?.kind === 'label' && label.anchor.y).toBeGreaterThanOrEqual(8);

    const clear = allCommands.find((c) => c.kind === 'clear');
    expect(clear?.kind === 'clear').toBe(true);
    expect('frameId' in clear!).toBe(false);
  });

  it('downgrades very short arrows (< 48 pt) into a pointer', () => {
    const t1 = makeTarget({ globalRect: { x: 200, y: 200, width: 20, height: 20 } });
    const t2 = makeTarget({ globalRect: { x: 210, y: 205, width: 20, height: 20 } });
    const cmds = planner.plan({ epoch: 1, action: 'draw_arrow', targets: [t1, t2] }, snap);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]?.kind).toBe('pointer');
    expect(() => OverlayCommandSchema.parse(cmds[0])).not.toThrow();
  });
});
