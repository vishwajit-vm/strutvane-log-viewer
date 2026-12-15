/**
 * Reading and writing the tool session cookie (RFC-0026 §2.3):
 * `HttpOnly; SameSite=Strict; Path=<tool path>`, plus `Secure` when the request came over https,
 * `Max-Age` 8 hours.
 *
 * The `__Host-` prefix is not used: it requires `Path=/`, and the cookie is scoped to the tool's
 * path so it never rides along on the app's other requests. The path scope is not a security
 * boundary (script on the same origin can still use it); the token is.
 *
 * @module
 */
import { SESSION_TTL_MS } from './session.ts'

/** Most same-named cookies looked at (a browser sends one per matching path). */
const MAX_SAME_NAME = 4

/**
 * Every value of cookie `name` in a `Cookie` header, in the order sent (the most specific path
 * first), at most four. Several can arrive when another path (for example `/`) set a cookie of
 * the same name; the caller accepts the request if any of them verifies.
 *
 * @example
 * readCookies('a=1; sv_inspector_session=x', 'sv_inspector_session') // ['x']
 */
export function readCookies(header: string | null, name: string): string[] {
  if (header === null || header === '') return []
  const values: string[] = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue
    values.push(part.slice(eq + 1).trim())
    if (values.length >= MAX_SAME_NAME) break
  }
  return values
}

/**
 * The `Set-Cookie` value for a new session.
 *
 * @example
 * sessionCookie('sv_inspector_session', value, '/_strutvane/inspector', false)
 */
export function sessionCookie(name: string, value: string, path: string, secure: boolean): string {
  return [
    `${name}=${value}`,
    `Path=${path}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

/**
 * The `Set-Cookie` value that removes the session cookie (sign-out, or a stale cookie after a
 * rotation).
 *
 * @example
 * clearSessionCookie('sv_inspector_session', '/_strutvane/inspector', false)
 */
export function clearSessionCookie(name: string, path: string, secure: boolean): string {
  return [
    `${name}=`,
    `Path=${path}`,
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

/**
 * Should the session cookie get `Secure`? Yes when the request URL is https **or** `APP_URL` is:
 * the framework builds the request URL from its bind address, so behind a TLS-terminating proxy
 * the URL says `http:` while browsers reach the app over https.
 *
 * @example
 * isHttps(new Request('https://shop.test/')) // true
 * isHttps(new Request('http://0.0.0.0:3000/'), 'https://shop.test') // true
 */
export function isHttps(request: Request, appUrl?: string): boolean {
  const https = (value: string): boolean =>
    URL.canParse(value) && new URL(value).protocol === 'https:'
  return https(request.url) || (appUrl !== undefined && https(appUrl))
}
