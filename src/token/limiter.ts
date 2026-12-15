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
 * limit). IPv6 addresses count per /64 (one host usually owns a whole /64 and can rotate through
 * it), IPv4-mapped IPv6 as the plain IPv4 address. On top, a **global ceiling** of
 * {@link MAX_GLOBAL_FAILURES} wrong presentations per window across all addresses refuses every
 * new presentation once reached, so rotating addresses can't keep guessing at scale. In Docker every host-side client arrives from the same gateway address, so another
 * machine that reaches the port can block new sign-ins for up to a minute; the window is short
 * for that reason.
 *
 * Local copy until the framework rate-limit store (`RateLimitStoreToken`) is wired in by a shared
 * helper (RFC-0026 §8).
 *
 * @module
 */
import { isIP } from 'node:net'

/** Wrong presentations allowed per window and address. */
export const MAX_FAILURES = 10

/** The window, in milliseconds. */
export const FAILURE_WINDOW_MS = 60_000

/** Wrong presentations allowed per window across all addresses together. */
export const MAX_GLOBAL_FAILURES = 100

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
  readonly maxGlobal?: number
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
  readonly #maxGlobal: number
  readonly #buckets = new Map<string, Bucket>()
  #global: Bucket | undefined

  constructor(options: FailureLimiterOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#max = options.max ?? MAX_FAILURES
    this.#windowMs = options.windowMs ?? FAILURE_WINDOW_MS
    this.#maxKeys = options.maxKeys ?? MAX_KEYS
    this.#maxGlobal = options.maxGlobal ?? MAX_GLOBAL_FAILURES
  }

  /**
   * Seconds to wait when `address` is over the limit (for `Retry-After`), else `undefined`.
   */
  blocked(address: string | undefined): number | undefined {
    const global = this.#liveGlobal()
    const bucket = this.#live(this.#key(address))
    const over = [global, bucket].filter(
      (b): b is Bucket =>
        b !== undefined && b.count >= (b === global ? this.#maxGlobal : this.#max),
    )
    if (over.length === 0) return undefined
    const resetAt = Math.max(...over.map((b) => b.resetAt))
    return Math.max(1, Math.ceil((resetAt - this.#now()) / 1000))
  }

  /** Count one wrong presentation from `address`. */
  fail(address: string | undefined): void {
    const key = this.#key(address)
    const now = this.#now()
    const bucket = this.#live(key)
    if (bucket === undefined) this.#buckets.set(key, { count: 1, resetAt: now + this.#windowMs })
    else bucket.count++
    const global = this.#liveGlobal()
    if (global === undefined) this.#global = { count: 1, resetAt: now + this.#windowMs }
    else global.count++
  }

  /** The bucket key: the address (IPv6 by /64), or the shared bucket (unknown, or the map is full). */
  #key(address: string | undefined): string {
    const trimmed = limiterKey(address)
    if (trimmed === '') return SHARED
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

  /** The global bucket if its window is still open. */
  #liveGlobal(): Bucket | undefined {
    if (this.#global !== undefined && this.#global.resetAt <= this.#now()) this.#global = undefined
    return this.#global
  }

  /** Drop every expired bucket. */
  #sweep(): void {
    const now = this.#now()
    for (const [key, bucket] of this.#buckets) if (bucket.resetAt <= now) this.#buckets.delete(key)
  }
}

/**
 * The bucket an address counts in: IPv4 as it is, IPv4-mapped IPv6 as its IPv4 address, other
 * IPv6 by its /64 prefix (one host or customer usually owns a whole /64). `''` for an unknown or
 * malformed address (the shared bucket).
 *
 * @example
 * limiterKey('2001:db8:1:2:aaaa::1') // '2001:db8:1:2::/64'
 * limiterKey('::ffff:10.0.0.1') // '10.0.0.1'
 */
export function limiterKey(address: string | undefined): string {
  const value = (address ?? '').trim().toLowerCase()
  if (value === '' || value.length > 64) return ''
  if (isIP(value) === 4) return value
  if (isIP(value) !== 6) return ''
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value.replace(/^::/, ''))
  if (mapped?.[1] !== undefined && isIP(mapped[1]) === 4) return mapped[1]
  const groups = expandIPv6(value)
  return groups === undefined ? '' : `${groups.slice(0, 4).join(':')}::/64`
}

/** The eight hextets of an IPv6 address (no leading zeros), or `undefined`. */
function expandIPv6(value: string): string[] | undefined {
  const [head = '', tail, extra] = value.split('::')
  if (extra !== undefined) return undefined
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  // A trailing embedded IPv4 (::1.2.3.4) counts as two hextets; only the prefix matters here.
  const last = right.length > 0 ? right : left
  const lastPart = last[last.length - 1]
  if (lastPart?.includes('.')) last.splice(last.length - 1, 1, '0', '0')
  const missing = 8 - left.length - right.length
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined
  const all = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right]
  return all.map((group) => group.replace(/^0+(?=.)/, ''))
}
