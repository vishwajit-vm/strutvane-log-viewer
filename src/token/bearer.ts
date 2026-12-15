/**
 * Reading a tool token from `Authorization: Bearer <token>` (RFC-0026 §2–§3).
 *
 * - One scheme only, `Bearer`, matched case-insensitively. Any other scheme (`Basic`, …) is not a
 *   tool credential at all: the request is treated as presenting nothing.
 * - The header length is capped, so a multi-megabyte header costs nothing to refuse. An oversized
 *   or empty bearer still counts as a (wrong) presentation, so it feeds the failure limit.
 * - The token is **never** read from the URL (`?token=` is ignored everywhere): query strings end
 *   up in browser history, `Referer` headers and proxy logs.
 *
 * @module
 */

/** Longest `Authorization` header read; longer ones never match. */
export const MAX_AUTHORIZATION_LENGTH = 1024

/**
 * The bearer value of a request: `undefined` when it presents no bearer at all, otherwise the
 * value (possibly `''` when it is empty or the header is too long, which never matches a token).
 *
 * @example
 * readBearer(new Request('http://localhost/', { headers: { authorization: 'Bearer abc' } })) // 'abc'
 * readBearer(new Request('http://localhost/')) // undefined
 */
export function readBearer(request: Request): string | undefined {
  const header = request.headers.get('authorization')
  if (header === null) return undefined
  const trimmed = header.trim()
  const space = trimmed.search(/\s/)
  const scheme = space < 0 ? trimmed : trimmed.slice(0, space)
  if (scheme.toLowerCase() !== 'bearer') return undefined
  if (header.length > MAX_AUTHORIZATION_LENGTH || space < 0) return ''
  return trimmed.slice(space).trim()
}
