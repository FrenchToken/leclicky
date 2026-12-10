// Deterministic randomness for the hand-drawn look (D10: wobble seed = hash(id)).
// Browser-safe: no Node imports.

/** 32-bit FNV-1a hash of a string (UTF-16 code units). */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 PRNG: returns a function yielding floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SeededRandom {
  /** float in [0, 1) */
  next(): number;
  /** float in [min, max) */
  range(min: number, max: number): number;
  /** float in [center − spread, center + spread) */
  jitter(center: number, spread: number): number;
  /** integer in [min, max] */
  int(min: number, max: number): number;
}

/** PRNG seeded by a string (e.g. an OverlayCommand id). Same seed → same sequence. */
export function seededRandom(seed: string): SeededRandom {
  const next = mulberry32(hashString(seed));
  return {
    next,
    range: (min, max) => min + next() * (max - min),
    jitter: (center, spread) => center + (next() * 2 - 1) * spread,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
  };
}
