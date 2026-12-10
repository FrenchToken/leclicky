import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  captureTurnPhoto,
  estimateSceneShift,
  readVideoMarks,
  sampleVideoKeyframes,
  VideoAR,
  VideoSceneFence,
  type VideoMark,
} from '../video-ar.js';

beforeEach(() => {
  vi.useFakeTimers();
  class BlobReader {
    result = '';
    onload?: () => void;
    async readAsDataURL(blob: Blob) {
      this.result = 'data:image/jpeg;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
      this.onload?.();
    }
  }
  vi.stubGlobal('FileReader', BlobReader);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Each canvas copies a sample's pixel value and identity on drawImage. Encoders record their source.
function camera() {
  const encodes: Array<{ source: unknown; value: number; width: number; height: number; quality: number }> = [];
  let value = 40;
  const doc = { hidden: false, createElement: () => new Canvas() };
  const video = { ownerDocument: doc, readyState: 2, paused: false, videoWidth: 1600, videoHeight: 900 };
  class Canvas {
    ownerDocument = doc;
    width = 300;
    height = 150;
    value = 0;
    source: unknown;
    getContext() {
      return {
        drawImage: (source: Canvas | typeof video) => {
          this.source = source;
          this.value = source instanceof Canvas ? source.value : value;
        },
        getImageData: () => ({ data: new Uint8ClampedArray(this.width * this.height * 4).fill(this.value) }),
      };
    }
    toBlob(callback: (blob: Blob) => void, type: string, quality: number) {
      encodes.push({ source: this.source, value: this.value, width: this.width, height: this.height, quality });
      callback(new Blob([new Uint8Array(this.width).fill(this.value)], { type }));
    }
  }
  return { video: video as unknown as HTMLVideoElement, doc, encodes, scene: (v: number) => { value = v; } };
}

it('emits after 300 ms of stability, at most once per 5 seconds and never mid-shake', async () => {
  const cam = camera();
  const onChange = vi.fn();
  const onStats = vi.fn();
  const stop = sampleVideoKeyframes(cam.video, onChange, { onStats });
  await vi.advanceTimersByTimeAsync(450);
  expect(onChange).toHaveBeenCalledOnce();
  cam.scene(44);
  await vi.advanceTimersByTimeAsync(5100);
  expect(onChange).toHaveBeenCalledOnce();
  for (const value of [75, 110, 75, 110]) {
    cam.scene(value);
    await vi.advanceTimersByTimeAsync(150);
    expect(onChange).toHaveBeenCalledOnce();
  }
  await vi.advanceTimersByTimeAsync(299);
  expect(onChange).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(onStats).toHaveBeenLastCalledWith({ deltaFromPrevious: 0, deltaFromEmitted: 70, stableMs: 300, emitted: true });
  cam.scene(145);
  await vi.advanceTimersByTimeAsync(4999);
  expect(onChange).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(101);
  expect(onChange).toHaveBeenCalledTimes(3);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('requires fresh stable samples after a pause or hidden tab', async () => {
  const cam = camera();
  let paused = true;
  const changed = vi.fn();
  const stop = sampleVideoKeyframes(cam.video, changed, { shouldPause: () => paused });
  await vi.advanceTimersByTimeAsync(5100);
  expect(changed).not.toHaveBeenCalled();
  paused = false;
  await vi.advanceTimersByTimeAsync(150);
  cam.doc.hidden = true;
  await vi.advanceTimersByTimeAsync(5100);
  expect(changed).not.toHaveBeenCalled();
  cam.doc.hidden = false;
  await vi.advanceTimersByTimeAsync(449);
  expect(changed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(changed).toHaveBeenCalledOnce();
  stop();
});

it('derives both JPEGs and the signature from one settled source at native resolution', async () => {
  const cam = camera();
  const photo = captureTurnPhoto(cam.video, { includeHighRes: true });
  cam.scene(95);
  await vi.advanceTimersByTimeAsync(319);
  expect(cam.encodes).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  const result = await photo;
  expect(result).toMatchObject({ settled: true, waitMs: 320, meanLuma: 95, width: 1600, height: 900 });
  expect(cam.encodes).toHaveLength(2);
  const [preview, high] = cam.encodes;
  expect(preview).toMatchObject({ width: 480, height: 270, value: 95, quality: 0.48 });
  expect(high).toMatchObject({ width: 1280, height: 720, value: 95, quality: 0.85 });
  expect(high.source).toBe(preview.source);
  expect(preview.source).not.toBe(cam.video);
  expect(result?.highResBlob?.type).toBe('image/jpeg');
  expect(result?.preview).toMatch(/^data:image\/jpeg;base64,/);
  expect(result?.highRes).toMatch(/^data:image\/jpeg;base64,/);
  expect(result?.sceneSignature).toEqual(new Uint8Array(24 * 16).fill(95));
  const fence = new VideoSceneFence();
  expect(fence.sameScene(fence.capture(result!.sceneSignature), fence.capture(new Uint8Array(384).fill(95)))).toBe(true);
});

it('keeps the latest usable frame at deadline and adapts preview size to its wire budget', async () => {
  const cam = camera();
  const photo = captureTurnPhoto(cam.video, { maxWaitMs: 170, previewMaxBytes: 220 });
  cam.scene(75);
  await vi.advanceTimersByTimeAsync(80);
  cam.scene(2);
  await vi.advanceTimersByTimeAsync(90);
  const result = await photo;
  expect(result).toMatchObject({ settled: false, waitMs: 170, meanLuma: 75 });
  expect(result!.preview.length).toBeLessThanOrEqual(220);
  expect(result!.highRes).toBeUndefined();
  expect(cam.encodes.length).toBeGreaterThan(1);
  expect(cam.encodes.at(-1)!.quality).toBeLessThan(cam.encodes[0].quality);
  expect(cam.encodes.every(encode => encode.value === 75)).toBe(true);
});

it('rejects black or unencodable frames', async () => {
  const cam = camera();
  cam.scene(3);
  const photo = captureTurnPhoto(cam.video);
  await vi.advanceTimersByTimeAsync(800);
  expect(await photo).toBeNull();
  expect(cam.encodes).toHaveLength(0);
  cam.scene(40);
  expect(await captureTurnPhoto(cam.video, { maxWaitMs: 0, previewMaxBytes: 1 })).toBeNull();
});

it("sameCoarseScene: " + "tolerates handheld box edge shift while rejecting a full scene swap", () => {
    const fence = new VideoSceneFence();
    const base = new Uint8Array(24 * 16).fill(220);
    const shifted = new Uint8Array(base);
    // Simulate a 4x4 tile moving at a medicine box edge (kills strict AR fence, passes coarse handheld fence)
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) shifted[y * 24 + x] = 40;
    const swapped = new Uint8Array(24 * 16).fill(85);
    const a = fence.capture(base);
    const b = fence.capture(shifted);
    const c = fence.capture(swapped);
    expect(fence.sameScene(a, b)).toBe(false);
    expect(fence.sameCoarseScene(a, b)).toBe(true);
    expect(fence.sameCoarseScene(a, c)).toBe(false);
});

it("estimateSceneShift: tracks 2D object translation and detects full scene swap", () => {
  const w = 24, h = 16;
  const make = (bx: number, by: number) => {
    const g = new Uint8Array(w * h).fill(200);
    for (let y = by; y < by + 6; y++) for (let x = bx; x < bx + 6; x++) g[y * w + x] = 40;
    return g;
  };
  const anchor = make(8, 5);
  const moved = make(10, 6); // +2 cols, +1 row
  const shift = estimateSceneShift(anchor, moved, w, h, 4);
  expect(shift.dx).toBeCloseTo(2 / w, 4);
  expect(shift.dy).toBeCloseTo(1 / h, 4);
  expect(shift.residual).toBeLessThan(2);

  const swapped = new Uint8Array(w * h).fill(20);
  const lost = estimateSceneShift(anchor, swapped, w, h, 4);
  expect(lost.residual).toBeGreaterThan(100);
});

it("readVideoMarks: accepts semantic accents and arrow labels", () => {
  const marks = readVideoMarks([
    { kind: "circle", roi: { x: 0.1, y: 0.2, width: 0.3, height: 0.3 }, step: 1, label: "Matin", accent: "take" },
    { kind: "arrow", from: { x: 0.2, y: 0.2 }, to: { x: 0.5, y: 0.5 }, label: "Ici", accent: "caution" },
  ]);
  expect(marks).toHaveLength(2);
  expect(readVideoMarks([{ kind: "circle", roi: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, accent: "invalid" }])).toBeUndefined();
});

interface BoxSpec {
  cx: number;
  cy: number;
  w: number;
  h: number;
  accent: readonly [number, number, number];
  variant: number;
}

function makeSyntheticRgba(
  boxes: readonly BoxSpec[],
  occluders: ReadonlyArray<{ x: number; y: number; w: number; h: number }> = [],
  width = 160,
  height = 120,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = (y * width + x) * 4;
      const g = 188 + ((x * 5 + y * 11) % 7) - 3;
      rgba[k] = g;
      rgba[k + 1] = g - 3;
      rgba[k + 2] = g - 7;
      rgba[k + 3] = 255;
    }
  }
  for (const box of boxes) {
    const x0 = Math.max(0, Math.floor(box.cx - box.w / 2));
    const x1 = Math.min(width - 1, Math.ceil(box.cx + box.w / 2));
    const y0 = Math.max(0, Math.floor(box.cy - box.h / 2));
    const y1 = Math.min(height - 1, Math.ceil(box.cy + box.h / 2));
    const [ar, ag, ab] = box.accent;
    for (let y = y0; y <= y1; y++) {
      const v = (y - (box.cy - box.h / 2)) / box.h;
      if (v < 0 || v > 1) continue;
      for (let x = x0; x <= x1; x++) {
        const u = (x - (box.cx - box.w / 2)) / box.w;
        if (u < 0 || u > 1) continue;
        let r = 242, g = 242, b = 240;
        if (u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92) {
          r = 50; g = 50; b = 55;
        } else if (v < 0.34) {
          r = ar; g = ag; b = ab;
        } else if (box.variant === 0) {
          if (u > 0.14 && u < 0.44 && v > 0.45 && v < 0.8) { r = ar * 0.5; g = ag * 0.5; b = ab * 0.5; }
          else if (u > 0.52 && u < 0.86 && ((v > 0.48 && v < 0.6) || (v > 0.68 && v < 0.8))) { r = 38; g = 42; b = 48; }
        } else {
          if (u > 0.56 && u < 0.86 && v > 0.45 && v < 0.82) { r = ar * 0.6; g = ag * 0.6; b = ab * 0.6; }
          else if (u > 0.14 && u < 0.48 && v > 0.52 && v < 0.66) { r = 36; g = 40; b = 46; }
        }
        const k = (y * width + x) * 4;
        rgba[k] = Math.round(r);
        rgba[k + 1] = Math.round(g);
        rgba[k + 2] = Math.round(b);
        rgba[k + 3] = 255;
      }
    }
  }
  for (const occ of occluders) {
    const x0 = Math.max(0, Math.floor(occ.x));
    const x1 = Math.min(width - 1, Math.ceil(occ.x + occ.w));
    const y0 = Math.max(0, Math.floor(occ.y));
    const y1 = Math.min(height - 1, Math.ceil(occ.y + occ.h));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const k = (y * width + x) * 4;
        rgba[k] = 10; rgba[k + 1] = 10; rgba[k + 2] = 10; rgba[k + 3] = 255;
      }
    }
  }
  return rgba;
}

function createVideoARHarness(initialFrame: Uint8ClampedArray) {
  let liveRgba = initialFrame;
  const ellipses: Array<{ x: number; y: number; rx: number; ry: number }> = [];
  const lines: Array<{ x: number; y: number }> = [];

  class StubResizeObserver {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  vi.stubGlobal('getComputedStyle', () => ({ objectFit: 'contain', objectPosition: '50% 50%' }));

  class FakeCanvas {
    width = 160;
    height = 120;
    style: Record<string, string> = {};
    ownerDocument: unknown;
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 640, height: 480 };
    }
    getContext() {
      return {
        drawImage: () => {},
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          if (w === 160 && h === 120) return { data: liveRgba };
          return { data: new Uint8ClampedArray(w * h * 4).fill(128) };
        },
        setTransform: () => {},
        clearRect: () => {
          ellipses.length = 0;
          lines.length = 0;
        },
        beginPath: () => {},
        ellipse: (x: number, y: number, rx: number, ry: number) => {
          ellipses.push({ x, y, rx, ry });
        },
        moveTo: (x: number, y: number) => {
          lines.push({ x, y });
        },
        lineTo: (x: number, y: number) => {
          lines.push({ x, y });
        },
        arc: () => {},
        stroke: () => {},
        fill: () => {},
        roundRect: () => {},
        measureText: (s: string) => ({ width: s.length * 8 }),
        fillText: () => {},
        lineCap: 'round',
        lineJoin: 'round',
        lineWidth: 1,
        strokeStyle: '',
        fillStyle: '',
        shadowBlur: 0,
        shadowColor: '',
        globalAlpha: 1,
        font: '',
        textAlign: 'start',
        textBaseline: 'alphabetic',
      };
    }
  }

  const doc = {
    hidden: false,
    createElement: () => {
      const c = new FakeCanvas();
      c.ownerDocument = doc;
      return c;
    },
  };
  const overlayCanvas = new FakeCanvas();
  overlayCanvas.ownerDocument = doc;
  const video = {
    ownerDocument: doc,
    readyState: 2,
    paused: false,
    videoWidth: 640,
    videoHeight: 480,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  return {
    video: video as unknown as HTMLVideoElement,
    canvas: overlayCanvas as unknown as HTMLCanvasElement,
    ellipses,
    lines,
    setLiveRgba: (rgba: Uint8ClampedArray) => {
      liveRgba = rgba;
    },
  };
}

it('VideoAR tracking: tracks two circles independently (opposite motion + zoom) and fires onTrackLost only for an occluded circle', () => {
  const boxA0: BoxSpec = { cx: 52, cy: 60, w: 28, h: 22, accent: [220, 55, 45], variant: 0 };
  const boxB0: BoxSpec = { cx: 110, cy: 60, w: 28, h: 22, accent: [40, 120, 225], variant: 1 };

  const harness = createVideoARHarness(makeSyntheticRgba([boxA0, boxB0]));
  const onTrackLost = vi.fn();
  const onMarksChange = vi.fn();

  const ar = new VideoAR(harness.video, harness.canvas, {
    tracking: true,
    onTrackLost,
    onMarksChange,
    trackerOptions: { lostAfterFrames: 4 },
  });

  const anchor = ar.captureScene(harness.video)!;
  expect(anchor.trackingFrame).toBeDefined();

  const marks: VideoMark[] = [
    {
      kind: 'circle',
      roi: { x: (boxA0.cx - boxA0.w / 2) / 160, y: (boxA0.cy - boxA0.h / 2) / 120, width: boxA0.w / 160, height: boxA0.h / 120 },
      label: 'Boîte A',
      step: 1,
      accent: 'take',
    },
    {
      kind: 'circle',
      roi: { x: (boxB0.cx - boxB0.w / 2) / 160, y: (boxB0.cy - boxB0.h / 2) / 120, width: boxB0.w / 160, height: boxB0.h / 120 },
      label: 'Boîte B',
      step: 2,
      accent: 'info',
    },
  ];

  expect(ar.setMarks(marks, anchor, { coarse: true })).toBe(true);
  expect(harness.ellipses).toHaveLength(2);
  const initialRxA = harness.ellipses[0]!.rx;

  // Move box A left (-16 px) + zoom +20%, while box B slides right (+16 px) at 30 fps (33 ms ticks)
  const steps = 10;
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const bA: BoxSpec = { ...boxA0, cx: boxA0.cx - 16 * t, w: boxA0.w * (1 + 0.2 * t), h: boxA0.h * (1 + 0.2 * t) };
    const bB: BoxSpec = { ...boxB0, cx: boxB0.cx + 16 * t };
    harness.setLiveRgba(makeSyntheticRgba([bA, bB]));
    vi.advanceTimersByTime(33);
  }
  // Settle 2 ticks
  const finalA: BoxSpec = { ...boxA0, cx: boxA0.cx - 16, w: boxA0.w * 1.2, h: boxA0.h * 1.2 };
  const finalB: BoxSpec = { ...boxB0, cx: boxB0.cx + 16 };
  harness.setLiveRgba(makeSyntheticRgba([finalA, finalB]));
  vi.advanceTimersByTime(66);

  expect(harness.ellipses).toHaveLength(2);
  // Box A moved left on 640px canvas and grew larger; Box B moved right
  expect(Math.abs(harness.ellipses[0]!.x / 640 - finalA.cx / 160)).toBeLessThan(0.03);
  expect(Math.abs(harness.ellipses[1]!.x / 640 - finalB.cx / 160)).toBeLessThan(0.03);
  expect(harness.ellipses[0]!.rx).toBeGreaterThan(initialRxA * 1.1);
  expect(onTrackLost).not.toHaveBeenCalled();

  // Occlude ONLY box B with a black rectangle for 4 ticks
  harness.setLiveRgba(
    makeSyntheticRgba(
      [finalA, finalB],
      [{ x: finalB.cx - finalB.w * 0.75, y: finalB.cy - finalB.h * 0.75, w: finalB.w * 1.5, h: finalB.h * 1.5 }],
    ),
  );
  vi.advanceTimersByTime(33 * 4);

  expect(onTrackLost).toHaveBeenCalledTimes(1);
  expect(onTrackLost).toHaveBeenCalledWith(1, marks[1]);
  expect(ar.hasMarks()).toBe(true);
  const states = ar.getTrackedStates();
  expect(states[0]!.lost).toBe(false);
  expect(states[1]!.lost).toBe(true);
  // Only box A's ellipse is drawn now
  expect(harness.ellipses).toHaveLength(1);
  expect(Math.abs(harness.ellipses[0]!.x / 640 - finalA.cx / 160)).toBeLessThan(0.03);

  ar.destroy();
});

it('VideoAR tracking: preserves global shift fallback for non-ROI arrow marks', () => {
  const box0: BoxSpec = { cx: 80, cy: 60, w: 36, h: 28, accent: [220, 80, 40], variant: 0 };
  const harness = createVideoARHarness(makeSyntheticRgba([box0]));
  const ar = new VideoAR(harness.video, harness.canvas, { tracking: true });
  const anchor = ar.captureScene(harness.video)!;

  expect(
    ar.setMarks([{ kind: 'arrow', from: { x: 0.3, y: 0.5 }, to: { x: 0.5, y: 0.5 }, label: 'Ici' }], anchor, { coarse: true }),
  ).toBe(true);
  const initialArrowStartX = harness.lines[0]!.x;

  // Shift entire scene right by +14 px (~2 cols on 24x16 grid)
  harness.setLiveRgba(makeSyntheticRgba([{ ...box0, cx: box0.cx + 14 }]));
  vi.advanceTimersByTime(33 * 3);

  expect(ar.hasMarks()).toBe(true);
  expect(harness.lines[0]!.x).toBeGreaterThan(initialArrowStartX + 20);

  ar.destroy();
});
