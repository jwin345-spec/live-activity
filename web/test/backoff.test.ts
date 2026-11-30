import { describe, expect, it } from 'vitest';
import { backoffDelay } from '../src/lib/backoff.js';

const opts = { baseMs: 100, maxMs: 2_000 };

describe('backoffDelay', () => {
  it('doubles the ceiling per attempt and draws from its upper half', () => {
    expect(backoffDelay(0, opts, () => 0)).toBe(50);
    expect(backoffDelay(0, opts, () => 0.999999)).toBe(100);
    expect(backoffDelay(3, opts, () => 0)).toBe(400);
    expect(backoffDelay(3, opts, () => 0.999999)).toBe(800);
  });

  it('caps at maxMs, even for absurd attempt counts', () => {
    expect(backoffDelay(10, opts, () => 0.999999)).toBe(2_000);
    expect(backoffDelay(10_000, opts, () => 0)).toBe(1_000);
  });

  it('treats negative or fractional attempts sanely', () => {
    expect(backoffDelay(-5, opts, () => 0)).toBe(50);
    expect(backoffDelay(1.7, opts, () => 0)).toBe(100);
  });

  it('spreads clients out (jitter) instead of retrying in lockstep', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffDelay(4, opts)));
    expect(delays.size).toBeGreaterThan(10);
    for (const d of delays) {
      expect(d).toBeGreaterThanOrEqual(800);
      expect(d).toBeLessThanOrEqual(1_600);
    }
  });
});
