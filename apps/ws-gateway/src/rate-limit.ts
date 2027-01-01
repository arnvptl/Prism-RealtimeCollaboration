/**
 * Per-connection token bucket.
 *
 * Tokens refill continuously at `refillPerSec` up to `capacity` (the allowed
 * burst). `now` returns milliseconds (the same unit as Date.now /
 * performance.now) and is injectable so unit tests can advance time without
 * sleeping.
 */
export class TokenBucket {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly now: () => number;
  private tokens: number;
  private lastRefillMs: number;

  constructor(capacity: number, refillPerSec: number, now: () => number = Date.now) {
    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new RangeError(`TokenBucket capacity must be a positive number (got ${capacity})`);
    }
    if (!Number.isFinite(refillPerSec) || refillPerSec <= 0) {
      throw new RangeError(
        `TokenBucket refillPerSec must be a positive number (got ${refillPerSec})`,
      );
    }
    this.capacity = capacity;
    this.refillPerMs = refillPerSec / 1000;
    this.now = now;
    this.tokens = capacity;
    this.lastRefillMs = now();
  }

  /** Consume `cost` tokens when available. Returns false when the bucket is exhausted. */
  tryConsume(cost = 1): boolean {
    if (!Number.isFinite(cost) || cost <= 0) {
      throw new RangeError(`TokenBucket cost must be a positive number (got ${cost})`);
    }
    this.refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }

  /** Current token count (after refilling to the current time). Exposed for diagnostics/tests. */
  get availableTokens(): number {
    this.refill();
    return this.tokens;
  }

  private refill(): void {
    const nowMs = this.now();
    const elapsedMs = nowMs - this.lastRefillMs;
    if (elapsedMs > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedMs * this.refillPerMs);
      this.lastRefillMs = nowMs;
    } else if (elapsedMs < 0) {
      // A backwards clock jump must not create tokens out of thin air; simply
      // re-anchor the refill timestamp at the new "now".
      this.lastRefillMs = nowMs;
    }
  }
}
