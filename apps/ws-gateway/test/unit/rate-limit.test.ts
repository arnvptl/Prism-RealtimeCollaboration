import { describe, expect, it } from 'vitest';
import { TokenBucket } from '../../src/rate-limit';

describe('TokenBucket', () => {
  it('allows a burst up to capacity and rejects beyond it', () => {
    let now = 1_000;
    const bucket = new TokenBucket(3, 10, () => now);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
    // No time has passed, so the bucket stays empty.
    expect(bucket.tryConsume()).toBe(false);
    expect(bucket.availableTokens).toBe(0);
  });

  it('refills continuously at refillPerSec', () => {
    let now = 0;
    const bucket = new TokenBucket(3, 10, () => now); // 10 tokens / second = 1 per 100 ms
    expect(bucket.tryConsume(3)).toBe(true);
    expect(bucket.tryConsume()).toBe(false);

    now += 50; // 0.5 tokens: not enough
    expect(bucket.tryConsume()).toBe(false);

    now += 50; // 1.0 tokens total
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);

    now += 250; // 2.5 tokens
    expect(bucket.availableTokens).toBeCloseTo(2.5, 5);
    expect(bucket.tryConsume(2)).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
  });

  it('never refills above capacity, even after a long idle period', () => {
    let now = 0;
    const bucket = new TokenBucket(4, 20, () => now);
    expect(bucket.tryConsume(4)).toBe(true);
    now += 60_000;
    expect(bucket.availableTokens).toBe(4);
    expect(bucket.tryConsume(4)).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
  });

  it('supports fractional refill rates', () => {
    let now = 0;
    const bucket = new TokenBucket(2, 0.5, () => now); // one token every 2 seconds
    expect(bucket.tryConsume(2)).toBe(true);
    now += 1_000;
    expect(bucket.tryConsume()).toBe(false);
    now += 1_000;
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
  });

  it('does not create tokens when the clock jumps backwards', () => {
    let now = 10_000;
    const bucket = new TokenBucket(2, 10, () => now);
    expect(bucket.tryConsume(2)).toBe(true);
    now = 5_000; // backwards jump
    expect(bucket.tryConsume()).toBe(false);
    expect(bucket.availableTokens).toBe(0);
    now = 5_100; // 100 ms after the re-anchored timestamp => 1 token
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);
  });

  it('defaults to Date.now and validates constructor arguments', () => {
    const bucket = new TokenBucket(1, 100);
    expect(bucket.tryConsume()).toBe(true);
    expect(bucket.tryConsume()).toBe(false);

    expect(() => new TokenBucket(0, 10)).toThrow(RangeError);
    expect(() => new TokenBucket(-1, 10)).toThrow(RangeError);
    expect(() => new TokenBucket(Number.NaN, 10)).toThrow(RangeError);
    expect(() => new TokenBucket(1, 0)).toThrow(RangeError);
    expect(() => new TokenBucket(1, -5)).toThrow(RangeError);
    expect(() => bucket.tryConsume(0)).toThrow(RangeError);
    expect(() => bucket.tryConsume(-1)).toThrow(RangeError);
  });
});
