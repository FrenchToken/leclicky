// Tiny requestAnimationFrame tween engine for the overlay. One loop for every mark, so
// "finish-drawing" (D9: complete any draw-on within ≤ 120 ms) can compress every in-flight tween.

export type Easing = (t: number) => number;

export interface Tween {
  id: number;
  owner: string; // mark id
  start: number; // ms, performance.now() timeline
  duration: number;
  easing: Easing;
  apply(progress: number): void;
  /** draw-on tweens are compressed by finish-drawing; fades are not. */
  drawOn: boolean;
  onDone?: () => void;
  started: boolean;
}

let nextId = 1;
const tweens = new Map<number, Tween>();
let rafHandle: number | null = null;

function frame(now: number): void {
  rafHandle = null;
  for (const t of [...tweens.values()]) {
    if (now < t.start) continue;
    t.started = true;
    const f = t.duration <= 0 ? 1 : Math.min(1, (now - t.start) / t.duration);
    t.apply(t.easing(f));
    if (f >= 1) {
      tweens.delete(t.id);
      t.onDone?.();
    }
  }
  if (tweens.size) rafHandle = requestAnimationFrame(frame);
}

function kick(): void {
  if (rafHandle === null && tweens.size) rafHandle = requestAnimationFrame(frame);
}

export function tween(
  owner: string,
  opts: { delay?: number; duration: number; easing: Easing; drawOn?: boolean; apply(p: number): void; onDone?: () => void },
): number {
  const id = nextId++;
  const t: Tween = {
    id,
    owner,
    start: performance.now() + (opts.delay ?? 0),
    duration: opts.duration,
    easing: opts.easing,
    apply: opts.apply,
    drawOn: opts.drawOn ?? false,
    onDone: opts.onDone,
    started: false,
  };
  // Apply the start state now so nothing flashes at its final state before the first frame.
  if (opts.duration > 0) opts.apply(opts.easing(0));
  tweens.set(id, t);
  kick();
  return id;
}

export function cancelTweens(owner: string): void {
  for (const t of [...tweens.values()]) if (t.owner === owner) tweens.delete(t.id);
}

/** Ends of every pending draw-on tween of an owner (ms timeline); 0 when none. */
export function drawOnEndsAt(owner: string): number {
  let end = 0;
  for (const t of tweens.values()) if (t.owner === owner && t.drawOn) end = Math.max(end, t.start + t.duration);
  return end;
}

export function hasDrawOn(owner: string): boolean {
  for (const t of tweens.values()) if (t.owner === owner && t.drawOn) return true;
  return false;
}

/**
 * D9: every in-flight draw-on completes within `windowMs`. A running tween keeps its current
 * progress and is re-timed to end at now + windowMs; a tween not yet started starts now (or a few
 * ms later, keeping order) with a duration ≤ windowMs.
 */
export function finishDrawing(windowMs: number): void {
  const now = performance.now();
  const pending = [...tweens.values()].filter((t) => t.drawOn);
  for (const t of pending) {
    const end = t.start + t.duration;
    if (end <= now + windowMs) continue;
    if (t.started || t.start <= now) {
      const f = Math.min(0.999, Math.max(0, (now - t.start) / Math.max(1, t.duration)));
      const d = windowMs / (1 - f);
      t.duration = d;
      t.start = now - f * d;
    } else {
      const lead = Math.min(t.start - now, windowMs * 0.4);
      t.start = now + lead;
      t.duration = Math.max(0, Math.min(t.duration, windowMs - lead));
    }
  }
  kick();
}

export function activeTweenCount(): number {
  return tweens.size;
}
