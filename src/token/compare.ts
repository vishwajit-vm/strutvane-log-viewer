/**
 * Constant-time secret comparison (RFC-0026 §3).
 *
 * Both sides are hashed with SHA-256 first and the two 32-byte digests are compared with
 * `timingSafeEqual`, so the time taken depends neither on where the first different character is
 * nor on how long either value is. There is no early return on a length mismatch: that is the
 * point of hashing first.
 *
 * Local copy until `@strutvane/framework/core` exports `compareSecret` (RFC-0026 §8); the
 * inspector, the log viewer and observability then drop their copies.
 *
 * @module
 */
import { createHash, timingSafeEqual } from 'node:crypto'

/** SHA-256 of a UTF-8 string. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Are `presented` and `expected` the same secret? Constant time in content and length.
 *
 * @example
 * compareSecret(bearerValue, configuredToken) // true only for an exact match
 */
export function compareSecret(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected))
}
