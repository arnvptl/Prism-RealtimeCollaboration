/**
 * Deterministic PRNG utilities. Every randomized convergence test is driven by
 * these helpers so failures are reproducible from the seed alone.
 */

export type Rng = () => number;

/** mulberry32 — small, fast, well-distributed 32-bit seeded PRNG. */
export function createSeededRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Uniform integer in [minInclusive, maxExclusive). */
export function randomInt(rng: Rng, minInclusive: number, maxExclusive: number): number {
  if (
    !Number.isInteger(minInclusive) ||
    !Number.isInteger(maxExclusive) ||
    maxExclusive <= minInclusive
  ) {
    throw new RangeError(`Invalid randomInt bounds [${minInclusive}, ${maxExclusive})`);
  }
  return minInclusive + Math.floor(rng() * (maxExclusive - minInclusive));
}

export function randomChoice<T>(rng: Rng, items: readonly T[]): T {
  if (items.length === 0) {
    throw new RangeError('Cannot pick from an empty list');
  }
  return items[randomInt(rng, 0, items.length)] as T;
}

/** Fisher–Yates shuffle returning a new array; input is never mutated. */
export function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(rng, 0, i + 1);
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}
