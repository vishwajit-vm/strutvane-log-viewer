/**
 * The failed-attempt limit for tool tokens (RFC-0026 §3): at most 10 wrong token presentations
 * per minute per client address. Only wrong credentials count (a wrong bearer, a wrong form
 * token); requests that present no credential don't, and neither does a stale session cookie (a
 * screen polling with an old cookie after a rotation must not lock its developer out).
 *
 * Over the limit, new token presentations (bearer or sign-in form) are refused **before** the
 * token is compared, so guessing stops being evaluated at all. Sessions that already exist (a
 * valid cookie) keep working.
 *
 * The counters live in this process, in a bounded map: when it is full, new addresses share one
 * overflow bucket (fail closed: an attacker spraying addresses throttles itself, never opens the
 * limit). In Docker every host-side client arrives from the same gateway address, so another
 * machine that reaches the port can block new sign-ins for up to a minute; the window is short
 * for that reason.
 *
 * Local copy until the framework rate-limit store (`RateLimitStoreToken`) is wired in by a shared
 * helper (RFC-0026 §8).
 *
 * @module
 */

/** Wrong presentations allowed per window and address. */
export const MAX_FAILURES = 10

/** The window, in milliseconds. */
export const FAILURE_WINDOW_MS = 60_000

/** Most addresses tracked before new ones share the overflow bucket. */
const MAX_KEYS = 10_000

/** The bucket used for unknown addresses and when the map is full. */
const SHARED = '\u0000shared'

interface Bucket {
  count: number
  resetAt: number
}

/**
 * Options for {@link FailureLimiter}.
 *
 * @example
 * new FailureLimiter({ now: () => clock.now() })
 */
export interface FailureLimiterOptions {
  readonly now?: () => number
  readonly max?: number
  readonly windowMs?: number
  readonly maxKeys?: number
}

/**
 * Counts wrong token presentations per client address.
 *
 * @example
 * const limiter = new FailureLimiter()
 * const wait = limiter.blocked(ip)
 * if (wait !== undefined) return tooManyRequests(wait)
 * if (!compareSecret(given, token)) limiter.fail(ip)
 */
export class FailureLimiter {
  readonly #now: () => number
  readonly #max: number
  readonly #windowMs: number
  readonly #maxKeys: number
  readonly #buckets = new Map<string, Bucket>()

  constructor(options: FailureLimiterOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#max = options.max ?? MAX_FAILURES
    this.#windowMs = options.windowMs ?? FAILURE_WINDOW_MS
    this.#maxKeys = options.maxKeys ?? MAX_KEYS
  }

  /**
   * Seconds to wait when `address` is over the limit (for `Retry-After`), else `undefined`.
   */
  blocked(address: string | undefined): number | undefined {
    const bucket = this.#live(this.#key(address))
    if (bucket === undefined || bucket.count < this.#max) return undefined
    return Math.max(1, Math.ceil((bucket.resetAt - this.#now()) / 1000))
  }

  /** Count one wrong presentation from `address`. */
  fail(address: string | undefined): void {
    const key = this.#key(address)
    const now = this.#now()
    const bucket = this.#live(key)
    if (bucket === undefined) this.#buckets.set(key, { count: 1, resetAt: now + this.#windowMs })
    else bucket.count++
  }

  /** The bucket key: the trimmed address, or the shared bucket (unknown, or the map is full). */
  #key(address: string | undefined): string {
    const trimmed = address?.trim().toLowerCase() ?? ''
    if (trimmed === '' || trimmed.length > 64) return SHARED
    if (this.#buckets.has(trimmed)) return trimmed
    if (this.#buckets.size >= this.#maxKeys) this.#sweep()
    return this.#buckets.size >= this.#maxKeys ? SHARED : trimmed
  }

  /** The bucket for `key` if its window is still open (an expired one is dropped). */
  #live(key: string): Bucket | undefined {
    const bucket = this.#buckets.get(key)
    if (bucket === undefined) return undefined
    if (bucket.resetAt <= this.#now()) {
      this.#buckets.delete(key)
      return undefined
    }
    return bucket
  }

  /** Drop every expired bucket. */
  #sweep(): void {
    const now = this.#now()
    for (const [key, bucket] of this.#buckets) if (bucket.resetAt <= now) this.#buckets.delete(key)
  }
}
