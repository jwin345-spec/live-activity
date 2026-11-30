export interface BackoffOptions {
  /** Delay ceiling for the first retry. */
  readonly baseMs: number;
  /** The ceiling never grows past this. */
  readonly maxMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 15_000 };

/**
 * Exponential backoff with "equal jitter": the ceiling doubles per attempt (capped at maxMs)
 * and the delay is drawn uniformly from [ceiling / 2, ceiling]. The jitter spreads out a herd
 * of clients that all lost the same server at once; keeping the lower half avoids the
 * near-zero delays that full jitter occasionally produces.
 *
 * @param attempt zero-based count of consecutive failed attempts.
 */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, Math.floor(attempt));
  const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** exponent);
  const half = ceiling / 2;
  return Math.round(half + random() * half);
}
