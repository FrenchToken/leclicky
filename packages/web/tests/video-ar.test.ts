import { describe, expect, it } from "vitest";
import { VideoSceneFence } from "../src/video-ar";

const scene = (level: number) => new Uint8Array(24 * 16).fill(level);

describe("video AR scene binding", () => {
  it("discards locate results after material motion, including motion followed by a return to the original view", () => {
    const fence = new VideoSceneFence();
    const original = fence.capture(scene(40));
    fence.beginLocate(original);
    const moved = fence.capture(scene(85));
    expect(moved.frameId).toBeGreaterThan(original.frameId);
    expect(fence.canApplyLocate(original, moved)).toBe(false);
    fence.observe(moved);
    expect(fence.canApplyLocate(original, fence.capture(scene(40)))).toBe(false);
  });

  it("invalidates marks on material motion and leaves them during small lighting changes", () => {
    const fence = new VideoSceneFence();
    fence.bindMarks(fence.capture(scene(60)));
    expect(fence.observe(fence.capture(scene(63)))).toBe(false);
    expect(fence.observe(fence.capture(scene(95)))).toBe(true);
    expect(fence.observe(fence.capture(scene(95)))).toBe(false);
  });

  it("clears marks when a local part of the frame changes substantially", () => {
    const fence = new VideoSceneFence();
    fence.bindMarks(fence.capture(scene(60)));
    const moved = scene(60);
    for (let y = 0; y < 4; y++) moved.fill(160, y * 24, y * 24 + 4);
    expect(fence.observe(fence.capture(moved))).toBe(true);
  });

  it("discards the older of two locate requests even when the scene stays the same", () => {
    const fence = new VideoSceneFence();
    const old = fence.capture(scene(40));
    const next = fence.capture(scene(40));
    fence.beginLocate(old);
    fence.beginLocate(next);
    expect(fence.canApplyLocate(old, next)).toBe(false);
    expect(fence.canApplyLocate(next, next)).toBe(true);
  });
});
