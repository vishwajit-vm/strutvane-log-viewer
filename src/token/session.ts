/**
 * The tool session cookie and its CSRF token (RFC-0026 §2.3 and §5). Nothing is stored on the
 * server: everything is derived from the tool's token.
 *
 * | Part | Value |
 * |---|---|
 * | key | `k = HMAC-SHA256(token, "strutvane:<tool>:session:v1")` |
 * | cookie | `<expiresMs>.<nonce>.<HMAC-SHA256(k, "<tool>:session:<expiresMs>.<nonce>")>` (base64url) |
 * | CSRF | `HMAC-SHA256(k, "csrf:" + <cookie value>)` |
 *
 * - The key is derived from the token, so **rotating the token ends every session at once**.
 * - The 16-byte random nonce makes every sign-in's cookie (and therefore its CSRF token) unique, so
 *   a CSRF token can't be replayed under another session.
 * - The tool name is part of both the key and the signed text, so one tool's cookie never opens
 *   another tool, even when both were given the same token.
 *
 * Local copy until `@strutvane/framework/core` ships `toolSession` (RFC-0026 §8).
 *
 * @module
 */
import { createHmac, randomBytes } from 'node:crypto'
import { compareSecret } from './compare.ts'

/** How long a session cookie stays valid: 8 hours. */
export const SESSION_TTL_MS: number = 8 * 60 * 60 * 1000

/** Clock skew tolerated for an `expires` in the future (beyond the normal lifetime). */
const FUTURE_SKEW_MS = 60_000

/** `<expiresMs>.<nonce (22)>.<mac (43)>`; anything else is refused before any crypto runs. */
const COOKIE_VALUE = /^(\d{1,16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/

/**
 * Signs and checks one tool's session cookies.
 *
 * @example
 * const sessions = toolSession('inspector', token)
 * const value = sessions.issue(Date.now())
 * sessions.verify(value, Date.now()) // true
 */
export interface ToolSession {
  /** A new cookie value, valid for {@link SESSION_TTL_MS} from `nowMs`. */
  issue(nowMs: number): string
  /** Is `value` a cookie this tool issued with this token, and not expired? */
  verify(value: string, nowMs: number): boolean
  /** The CSRF token bound to the session `value` (only meaningful for a verified value). */
  csrf(value: string): string
}

function hmac(key: Buffer | string, text: string): Buffer {
  return createHmac('sha256', key).update(text, 'utf8').digest()
}

/**
 * Create the session signer for `tool` (`inspector`, `log-viewer`) and its configured token.
 *
 * @example
 * toolSession('log-viewer', token).issue(Date.now())
 */
export function toolSession(tool: string, token: string): ToolSession {
  const key = hmac(token, `strutvane:${tool}:session:v1`)
  const mac = (expires: string, nonce: string): string =>
    hmac(key, `${tool}:session:${expires}.${nonce}`).toString('base64url')
  return {
    issue(nowMs) {
      const expires = String(Math.floor(nowMs) + SESSION_TTL_MS)
      const nonce = randomBytes(16).toString('base64url')
      return `${expires}.${nonce}.${mac(expires, nonce)}`
    },
    verify(value, nowMs) {
      const match = COOKIE_VALUE.exec(value)
      if (match === null) return false
      const [, expiresText = '', nonce = '', given = ''] = match
      const expires = Number(expiresText)
      if (!Number.isSafeInteger(expires) || expires <= nowMs) return false
      // A value that claims to live longer than any cookie we issue was not issued by us.
      if (expires > nowMs + SESSION_TTL_MS + FUTURE_SKEW_MS) return false
      return compareSecret(given, mac(expiresText, nonce))
    },
    csrf(value) {
      return hmac(key, `csrf:${value}`).toString('base64url')
    },
  }
}
