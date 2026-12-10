import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRACK_HEIGHT,
  DEFAULT_TRACK_WIDTH,
  MultiObjectTracker,
  downsampleLuma,
  rgbaToTrackingFrame,
  type TrackingFrame,
} from '../object-tracker.js';

interface SyntheticBox {
  cx: number; // pixels in 160x120
  cy: number;
  w: number;
  h: number;
  accentRgb: readonly [number, number, number];
  variant: number;
  flat?: boolean;
}

interface RenderSceneOptions {
  width?: number;
  height?: number;
  boxes: readonly SyntheticBox[];
  gain?: number;
  bias?: number;
  occluders?: ReadonlyArray<{ x: number; y: number; w: number; h: number; rgb: readonly [number, number, number] }>;
}

const clampByte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/**
 * Render a deterministic synthetic 160x120 RGBA scene with textured medicine boxes.
 * Box features are evaluated in normalized local coordinates (u, v) in [0, 1] so
 * zooming/scaling a box scales its internal print and borders realistically.
 */
function renderSceneRgba(opts: RenderSceneOptions): Uint8ClampedArray {
  const width = opts.width ?? DEFAULT_TRACK_WIDTH;
  const height = opts.height ?? DEFAULT_TRACK_HEIGHT;
  const gain = opts.gain ?? 1.0;
  const bias = opts.bias ?? 0;
  const rgba = new Uint8ClampedArray(width * height * 4);

  // Subtle table background
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = (y * width + x) * 4;
      const grain = ((x * 7 + y * 13) % 9) - 4;
      const base = 190 + grain * 0.5 + (y / height) * 10;
      rgba[k] = clampByte(base * gain + bias);
      rgba[k + 1] = clampByte((base - 4) * gain + bias);
      rgba[k + 2] = clampByte((base - 10) * gain + bias);
      rgba[k + 3] = 255;
    }
  }

  for (const box of opts.boxes) {
    const x0 = Math.max(0, Math.floor(box.cx - box.w / 2));
    const x1 = Math.min(width - 1, Math.ceil(box.cx + box.w / 2));
    const y0 = Math.max(0, Math.floor(box.cy - box.h / 2));
    const y1 = Math.min(height - 1, Math.ceil(box.cy + box.h / 2));
    const [ar, ag, ab] = box.accentRgb;

    for (let y = y0; y <= y1; y++) {
      const v = (y - (box.cy - box.h / 2)) / box.h;
      if (v < 0 || v > 1) continue;
      for (let x = x0; x <= x1; x++) {
        const u = (x - (box.cx - box.w / 2)) / box.w;
        if (u < 0 || u > 1) continue;

        let r = 242;
        let g = 242;
        let b = 240;

        if (box.flat) {
          r = ar;
          g = ag;
          b = ab;
        } else {
          // Outer box rim
          if (u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92) {
            r = 55;
            g = 55;
            b = 60;
          } else if (v < 0.34) {
            // Colored top brand stripe
            r = ar;
            g = ag;
            b = ab;
          } else if (box.variant % 3 === 0) {
            // Variant 0: left badge + two text bars + diagonal mark
            if (u > 0.14 && u < 0.42 && v > 0.44 && v < 0.78) {
              r = ar * 0.55;
              g = ag * 0.55;
              b = ab * 0.55;
            } else if (u > 0.5 && u < 0.86 && ((v > 0.46 && v < 0.57) || (v > 0.66 && v < 0.77))) {
              r = 40;
              g = 44;
              b = 52;
            }
          } else if (box.variant % 3 === 1) {
            // Variant 1: right dosage pill + asymmetric stripes
            if (u > 0.56 && u < 0.86 && v > 0.44 && v < 0.82) {
              r = ar * 0.65;
              g = ag * 0.65;
              b = ab * 0.65;
            } else if (u > 0.14 && u < 0.48 && v > 0.5 && v < 0.64) {
              r = 35;
              g = 40;
              b = 45;
            } else if (u > 0.14 && u < 0.38 && v > 0.72 && v < 0.84) {
              r = 70;
              g = 75;
              b = 80;
            }
          } else {
            // Variant 2: centered cross / emblem + bottom band
            if (v > 0.76) {
              r = ar * 0.7;
              g = ag * 0.7;
              b = ab * 0.7;
            } else if ((u > 0.42 && u < 0.58 && v > 0.4 && v < 0.72) || (u > 0.26 && u < 0.74 && v > 0.5 && v < 0.62)) {
              r = 38;
              g = 42;
              b = 48;
            }
          }
        }

        const k = (y * width + x) * 4;
        rgba[k] = clampByte(r * gain + bias);
        rgba[k + 1] = clampByte(g * gain + bias);
        rgba[k + 2] = clampByte(b * gain + bias);
        rgba[k + 3] = 255;
      }
    }
  }

  for (const occ of opts.occluders ?? []) {
    const x0 = Math.max(0, Math.floor(occ.x));
    const x1 = Math.min(width - 1, Math.ceil(occ.x + occ.w));
    const y0 = Math.max(0, Math.floor(occ.y));
    const y1 = Math.min(height - 1, Math.ceil(occ.y + occ.h));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const k = (y * width + x) * 4;
        rgba[k] = occ.rgb[0];
        rgba[k + 1] = occ.rgb[1];
        rgba[k + 2] = occ.rgb[2];
        rgba[k + 3] = 255;
      }
    }
  }

  return rgba;
}

function renderFrame(opts: RenderSceneOptions): TrackingFrame {
  const w = opts.width ?? DEFAULT_TRACK_WIDTH;
  const h = opts.height ?? DEFAULT_TRACK_HEIGHT;
  return rgbaToTrackingFrame(renderSceneRgba(opts), w, h);
}

function boxToRoi(box: SyntheticBox, w = DEFAULT_TRACK_WIDTH, h = DEFAULT_TRACK_HEIGHT) {
  return {
    x: (box.cx - box.w / 2) / w,
    y: (box.cy - box.h / 2) / h,
    width: box.w / w,
    height: box.h / h,
  };
}

describe('MultiObjectTracker', () => {
  it('tracks two textured boxes moving in opposite directions independently with < 3% center error', () => {
    const W = DEFAULT_TRACK_WIDTH;
    const H = DEFAULT_TRACK_HEIGHT;
    const boxA0: SyntheticBox = { cx: 48, cy: 56, w: 28, h: 22, accentRgb: [220, 55, 45], variant: 0 };
    const boxB0: SyntheticBox = { cx: 112, cy: 66, w: 28, h: 22, accentRgb: [40, 110, 220], variant: 1 };

    const anchor = renderFrame({ boxes: [boxA0, boxB0] });
    const tracker = new MultiObjectTracker();
    tracker.init(anchor, [
      { markIndex: 0, id: 'boxA', roi: boxToRoi(boxA0) },
      { markIndex: 1, id: 'boxB', roi: boxToRoi(boxB0) },
    ]);

    // Animate 12 frames: box A slides left (-18 px) & up (-6 px) while box B slides right (+16 px) & down (+8 px)
    let latest = tracker.getStates();
    let maxErrA = 0;
    let maxErrB = 0;
    const steps = 12;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const boxA: SyntheticBox = { ...boxA0, cx: boxA0.cx - 18 * t, cy: boxA0.cy - 6 * t };
      const boxB: SyntheticBox = { ...boxB0, cx: boxB0.cx + 16 * t, cy: boxB0.cy + 8 * t };
      latest = tracker.update(renderFrame({ boxes: [boxA, boxB] }));

      const stA = latest[0]!;
      const stB = latest[1]!;
      const errA = Math.hypot((stA.roi.x + stA.roi.width / 2) - boxA.cx / W, (stA.roi.y + stA.roi.height / 2) - boxA.cy / H);
      const errB = Math.hypot((stB.roi.x + stB.roi.width / 2) - boxB.cx / W, (stB.roi.y + stB.roi.height / 2) - boxB.cy / H);
      maxErrA = Math.max(maxErrA, errA);
      maxErrB = Math.max(maxErrB, errB);
    }

    // Settle 2 ticks on final frame
    const finalA: SyntheticBox = { ...boxA0, cx: boxA0.cx - 18, cy: boxA0.cy - 6 };
    const finalB: SyntheticBox = { ...boxB0, cx: boxB0.cx + 16, cy: boxB0.cy + 8 };
    const finalFrame = renderFrame({ boxes: [finalA, finalB] });
    latest = tracker.update(finalFrame);
    latest = tracker.update(finalFrame);

    const stA = latest[0]!;
    const stB = latest[1]!;
    const finalErrA = Math.abs((stA.roi.x + stA.roi.width / 2) - finalA.cx / W);
    const finalErrB = Math.abs((stB.roi.x + stB.roi.width / 2) - finalB.cx / W);

    expect(stA.lost).toBe(false);
    expect(stB.lost).toBe(false);
    expect(stA.confidence).toBeGreaterThan(0.75);
    expect(stB.confidence).toBeGreaterThan(0.75);
    expect(finalErrA).toBeLessThan(0.03);
    expect(finalErrB).toBeLessThan(0.03);
    expect(maxErrA).toBeLessThan(0.03);
    expect(maxErrB).toBeLessThan(0.03);
  });

  it('tracks simultaneous opposite translation AND +20% zoom on box A while box B slides away', () => {
    const W = DEFAULT_TRACK_WIDTH;
    const boxA0: SyntheticBox = { cx: 54, cy: 60, w: 26, h: 20, accentRgb: [230, 70, 50], variant: 0 };
    const boxB0: SyntheticBox = { cx: 108, cy: 60, w: 26, h: 20, accentRgb: [45, 165, 95], variant: 1 };

    const tracker = new MultiObjectTracker();
    tracker.init(renderFrame({ boxes: [boxA0, boxB0] }), [
      { markIndex: 0, roi: boxToRoi(boxA0) },
      { markIndex: 1, roi: boxToRoi(boxB0) },
    ]);

    let states = tracker.getStates();
    const steps = 12;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const scaleA = 1 + 0.2 * t;
      const boxA: SyntheticBox = {
        ...boxA0,
        cx: boxA0.cx - 18 * t,
        w: boxA0.w * scaleA,
        h: boxA0.h * scaleA,
      };
      const boxB: SyntheticBox = { ...boxB0, cx: boxB0.cx + 15 * t };
      states = tracker.update(renderFrame({ boxes: [boxA, boxB] }));
    }

    const finalA: SyntheticBox = { ...boxA0, cx: boxA0.cx - 18, w: boxA0.w * 1.2, h: boxA0.h * 1.2 };
    const finalB: SyntheticBox = { ...boxB0, cx: boxB0.cx + 15 };
    const endFrame = renderFrame({ boxes: [finalA, finalB] });
    for (let k = 0; k < 3; k++) states = tracker.update(endFrame);

    const stA = states[0]!;
    const stB = states[1]!;
    expect(stA.lost).toBe(false);
    expect(stB.lost).toBe(false);
    expect(Math.abs((stA.roi.x + stA.roi.width / 2) - finalA.cx / W)).toBeLessThan(0.03);
    expect(Math.abs((stB.roi.x + stB.roi.width / 2) - finalB.cx / W)).toBeLessThan(0.03);
    // Box A grew ~20% while box B stayed near 1.0x
    expect(stA.scale).toBeGreaterThan(1.13);
    expect(stA.scale).toBeLessThan(1.27);
    expect(stB.scale).toBeGreaterThan(0.94);
    expect(stB.scale).toBeLessThan(1.06);
  });

  it('tracks scale up +20% and scale down -15% smoothly on width and height', () => {
    const box0: SyntheticBox = { cx: 80, cy: 60, w: 30, h: 24, accentRgb: [220, 120, 30], variant: 2 };
    const tracker = new MultiObjectTracker();
    tracker.init(renderFrame({ boxes: [box0] }), [{ markIndex: 0, roi: boxToRoi(box0) }]);

    const initialW = box0.w / DEFAULT_TRACK_WIDTH;
    const initialH = box0.h / DEFAULT_TRACK_HEIGHT;

    // Phase 1: zoom in smoothly to +20% (1.20x)
    const upScales: number[] = [];
    for (let s = 1; s <= 12; s++) {
      const scale = 1 + (0.2 * s) / 12;
      const st = tracker.update(renderFrame({ boxes: [{ ...box0, w: box0.w * scale, h: box0.h * scale }] }))[0]!;
      upScales.push(st.scale);
    }
    for (let k = 0; k < 4; k++) {
      tracker.update(renderFrame({ boxes: [{ ...box0, w: box0.w * 1.2, h: box0.h * 1.2 }] }));
    }
    const peak = tracker.getByMarkIndex(0)!;
    expect(peak.lost).toBe(false);
    expect(peak.roi.width / initialW).toBeGreaterThan(1.14);
    expect(peak.roi.width / initialW).toBeLessThan(1.26);
    expect(peak.roi.height / initialH).toBeGreaterThan(1.14);
    expect(peak.roi.height / initialH).toBeLessThan(1.26);
    // Check smooth progression (no wild single-tick jumps > 10%)
    for (let i = 1; i < upScales.length; i++) {
      expect(Math.abs(upScales[i]! - upScales[i - 1]!)).toBeLessThan(0.1);
    }

    // Phase 2: zoom back out smoothly to -15% from initial (0.85x)
    const downScales: number[] = [];
    for (let s = 1; s <= 16; s++) {
      const scale = 1.2 - (0.35 * s) / 16; // 1.20 -> 0.85
      const st = tracker.update(renderFrame({ boxes: [{ ...box0, w: box0.w * scale, h: box0.h * scale }] }))[0]!;
      downScales.push(st.scale);
    }
    for (let k = 0; k < 4; k++) {
      tracker.update(renderFrame({ boxes: [{ ...box0, w: box0.w * 0.85, h: box0.h * 0.85 }] }));
    }
    const shrunk = tracker.getByMarkIndex(0)!;
    expect(shrunk.lost).toBe(false);
    expect(shrunk.roi.width / initialW).toBeGreaterThan(0.79);
    expect(shrunk.roi.width / initialW).toBeLessThan(0.91);
    expect(shrunk.roi.height / initialH).toBeGreaterThan(0.79);
    expect(shrunk.roi.height / initialH).toBeLessThan(0.91);
    for (let i = 1; i < downScales.length; i++) {
      expect(Math.abs(downScales[i]! - downScales[i - 1]!)).toBeLessThan(0.1);
    }
  });

  it('tolerates auto-exposure brightness and contrast shifts without losing lock', () => {
    const W = DEFAULT_TRACK_WIDTH;
    const box0: SyntheticBox = { cx: 64, cy: 58, w: 28, h: 22, accentRgb: [50, 140, 210], variant: 0 };
    const tracker = new MultiObjectTracker();
    tracker.init(renderFrame({ boxes: [box0] }), [{ markIndex: 0, roi: boxToRoi(box0) }]);

    const exposures = [
      { gain: 1.0, bias: 25 },
      { gain: 0.78, bias: -18 },
      { gain: 1.22, bias: 12 },
      { gain: 0.72, bias: 30 },
      { gain: 1.15, bias: -22 },
      { gain: 0.85, bias: 18 },
    ];
    let st = tracker.getByMarkIndex(0)!;
    for (let i = 0; i < exposures.length; i++) {
      const box = { ...box0, cx: box0.cx + (i + 1) * 3, cy: box0.cy - (i + 1) * 1.5 };
      st = tracker.update(renderFrame({ boxes: [box], ...exposures[i]! }))[0]!;
      expect(st.lost).toBe(false);
      expect(st.confidence).toBeGreaterThan(0.7);
    }
    const finalX = (box0.cx + exposures.length * 3) / W;
    expect(Math.abs((st.roi.x + st.roi.width / 2) - finalX)).toBeLessThan(0.03);
  });

  it('marks ONLY an occluded box as lost while keeping sibling boxes locked, and supports recovery', () => {
    const box0: SyntheticBox = { cx: 36, cy: 56, w: 26, h: 20, accentRgb: [220, 60, 50], variant: 0 };
    const box1: SyntheticBox = { cx: 82, cy: 60, w: 26, h: 20, accentRgb: [40, 150, 220], variant: 1 };
    const box2: SyntheticBox = { cx: 126, cy: 62, w: 26, h: 20, accentRgb: [50, 175, 95], variant: 2 };

    const tracker = new MultiObjectTracker({ lostAfterFrames: 4 });
    tracker.init(renderFrame({ boxes: [box0, box1, box2] }), [
      { markIndex: 0, roi: boxToRoi(box0) },
      { markIndex: 1, roi: boxToRoi(box1) },
      { markIndex: 2, roi: boxToRoi(box2) },
    ]);

    // Cover ONLY box1 with a black rectangle for 5 ticks while box0 & box2 slide slightly
    const justLostTicks: number[] = [];
    for (let tick = 1; tick <= 5; tick++) {
      const b0 = { ...box0, cx: box0.cx - tick * 1.5 };
      const b2 = { ...box2, cx: box2.cx + tick * 1.5 };
      const frame = renderFrame({
        boxes: [b0, box1, b2],
        occluders: [{ x: box1.cx - box1.w * 0.75, y: box1.cy - box1.h * 0.75, w: box1.w * 1.5, h: box1.h * 1.5, rgb: [12, 12, 12] }],
      });
      const states = tracker.update(frame);
      expect(states[0]!.lost).toBe(false);
      expect(states[2]!.lost).toBe(false);
      if (states[1]!.justLost) justLostTicks.push(tick);
      if (tick < 4) {
        expect(states[1]!.lost).toBe(false);
      } else {
        expect(states[1]!.lost).toBe(true);
      }
    }

    // justLost must fire exactly once on the transition frame (tick 4)
    expect(justLostTicks).toEqual([4]);

    // Uncover box1 -> recovers cleanly
    const recoveredStates = tracker.update(
      renderFrame({
        boxes: [{ ...box0, cx: box0.cx - 7.5 }, box1, { ...box2, cx: box2.cx + 7.5 }],
      }),
    );
    expect(recoveredStates[0]!.lost).toBe(false);
    expect(recoveredStates[1]!.lost).toBe(false);
    expect(recoveredStates[2]!.lost).toBe(false);
  });

  it('marks an object lost when it leaves the frame while keeping another object locked', () => {
    const boxA: SyntheticBox = { cx: 44, cy: 60, w: 26, h: 20, accentRgb: [220, 60, 50], variant: 0 };
    const boxB: SyntheticBox = { cx: 132, cy: 60, w: 26, h: 20, accentRgb: [40, 140, 220], variant: 1 };

    const tracker = new MultiObjectTracker({ lostAfterFrames: 4 });
    tracker.init(renderFrame({ boxes: [boxA, boxB] }), [
      { markIndex: 0, roi: boxToRoi(boxA) },
      { markIndex: 1, roi: boxToRoi(boxB) },
    ]);

    // Slide boxB completely off the right edge while boxA moves gently left
    let states = tracker.getStates();
    for (let tick = 1; tick <= 8; tick++) {
      const movedA = { ...boxA, cx: boxA.cx - tick * 1.2 };
      const movedB = { ...boxB, cx: boxB.cx + tick * 8 };
      states = tracker.update(renderFrame({ boxes: [movedA, movedB] }));
    }

    expect(states[0]!.lost).toBe(false);
    expect(states[1]!.lost).toBe(true);
    const expectedAx = (boxA.cx - 8 * 1.2) / DEFAULT_TRACK_WIDTH;
    expect(Math.abs((states[0]!.roi.x + states[0]!.roi.width / 2) - expectedAx)).toBeLessThan(0.03);
  });

  it('tracks grayscale-only frames and flat-colored boxes cleanly', () => {
    const textured: SyntheticBox = { cx: 48, cy: 56, w: 26, h: 20, accentRgb: [90, 90, 90], variant: 0 };
    const flat: SyntheticBox = { cx: 112, cy: 64, w: 24, h: 20, accentRgb: [50, 50, 50], variant: 1, flat: true };

    const fullAnchor = renderFrame({ boxes: [textured, flat] });
    const grayAnchor: TrackingFrame = { width: fullAnchor.width, height: fullAnchor.height, luma: fullAnchor.luma };

    const tracker = new MultiObjectTracker();
    tracker.init(grayAnchor, [
      { markIndex: 0, roi: boxToRoi(textured) },
      { markIndex: 1, roi: boxToRoi(flat) },
    ]);

    const movedTex = { ...textured, cx: textured.cx + 8, cy: textured.cy - 4 };
    const movedFlat = { ...flat, cx: flat.cx - 7, cy: flat.cy + 5 };
    const fullLive = renderFrame({ boxes: [movedTex, movedFlat] });
    const grayLive: TrackingFrame = { width: fullLive.width, height: fullLive.height, luma: fullLive.luma };

    let states = tracker.update(grayLive);
    states = tracker.update(grayLive);
    expect(states[0]!.lost).toBe(false);
    expect(states[1]!.lost).toBe(false);
    expect(Math.abs((states[0]!.roi.x + states[0]!.roi.width / 2) - movedTex.cx / DEFAULT_TRACK_WIDTH)).toBeLessThan(0.03);
    expect(Math.abs((states[1]!.roi.x + states[1]!.roi.width / 2) - movedFlat.cx / DEFAULT_TRACK_WIDTH)).toBeLessThan(0.03);

    const sig = downsampleLuma(fullLive.luma, DEFAULT_TRACK_WIDTH, DEFAULT_TRACK_HEIGHT, 24, 16);
    expect(sig.length).toBe(24 * 16);
  });

  it('meets < 12 ms/frame performance budget for 6 simultaneous tracked objects on 160x120', () => {
    const baseBoxes: SyntheticBox[] = [
      { cx: 30, cy: 32, w: 22, h: 18, accentRgb: [220, 50, 45], variant: 0 },
      { cx: 80, cy: 32, w: 22, h: 18, accentRgb: [40, 115, 225], variant: 1 },
      { cx: 130, cy: 32, w: 22, h: 18, accentRgb: [45, 175, 90], variant: 2 },
      { cx: 30, cy: 86, w: 22, h: 18, accentRgb: [225, 140, 35], variant: 0 },
      { cx: 80, cy: 86, w: 22, h: 18, accentRgb: [160, 65, 210], variant: 1 },
      { cx: 130, cy: 86, w: 22, h: 18, accentRgb: [35, 175, 185], variant: 2 },
    ];

    const frames: TrackingFrame[] = [];
    for (let f = 0; f <= 60; f++) {
      const boxes = baseBoxes.map((b, i) => ({
        ...b,
        cx: b.cx + Math.sin(f * 0.2 + i) * 6,
        cy: b.cy + Math.cos(f * 0.17 + i) * 4,
        w: b.w * (1 + 0.08 * Math.sin(f * 0.12 + i)),
        h: b.h * (1 + 0.08 * Math.sin(f * 0.12 + i)),
      }));
      frames.push(renderFrame({ boxes }));
    }

    const tracker = new MultiObjectTracker();
    tracker.init(
      frames[0]!,
      baseBoxes.map((b, i) => ({ markIndex: i, roi: boxToRoi(b) })),
    );

    // JIT warmup (10 frames)
    for (let f = 1; f <= 10; f++) tracker.update(frames[f]!);

    // Measure 50 live frames with 6 simultaneous objects
    const measuredFrames = 50;
    const t0 = performance.now();
    for (let f = 11; f <= 60; f++) {
      const states = tracker.update(frames[f]!);
      expect(states).toHaveLength(6);
    }
    const elapsedMs = performance.now() - t0;
    const avgMs = elapsedMs / measuredFrames;

    // Allow headroom for shared CI runners (ubuntu-latest) and parallel Vitest
    // workers while remaining well within the 33.3 ms budget for 30 fps tracking.
    expect(avgMs).toBeLessThan(12.0);
    // Verify all 6 remained locked through the benchmark
    for (const st of tracker.getStates()) {
      expect(st.lost).toBe(false);
    }
  });
});
