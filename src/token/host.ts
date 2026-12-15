/**
 * Where the sign-in form may be offered, and which `Origin` a sign-in may come from
 * (RFC-0026 §2 and §5).
 *
 * The form is proof that the tool exists, so it is offered only when the `Host` header is a
 * loopback name (`localhost`, `127.0.0.1`, `[::1]`, any port) or the host of `APP_URL`. That
 * hides it from DNS-rebinding pages (they carry their own host name) and from scanners that use
 * the bare IP address. It only hides: a client on the network can send `Host: localhost` itself,
 * which is why the form is never the protection; the token is. The Docker case
 * (`Host: localhost:3002`) passes.
 *
 * @module
 */

/** The loopback names the form is offered on (with any port). */
const LOOPBACK_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The lowercase host name (no port) of a `Host` header, or `undefined` when it is missing or not
 * a plain `host[:port]` authority.
 *
 * @example
 * hostName('LocalHost:3002') // 'localhost'
 */
export function hostName(value: string | null): string | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 255 || /[\s/\\?#@]/.test(trimmed)) return undefined
  if (!URL.canParse(`http://${trimmed}`)) return undefined
  return new URL(`http://${trimmed}`).hostname.toLowerCase().replace(/\.$/, '')
}

/** The host name of `APP_URL`, lowercase, or `undefined` when it is unset or not a URL. */
function appUrlHost(appUrl: string | undefined): string | undefined {
  const text = appUrl?.trim()
  if (text === undefined || text === '' || !URL.canParse(text)) return undefined
  return new URL(text).hostname.toLowerCase().replace(/\.$/, '')
}

/**
 * May the sign-in form be offered for this request (by its `Host` header)?
 *
 * @example
 * signInHostAllowed(new Request('http://0.0.0.0:3002/x', { headers: { host: 'localhost:3002' } }), undefined) // true
 */
export function signInHostAllowed(request: Request, appUrl: string | undefined): boolean {
  const name = hostName(request.headers.get('host'))
  if (name === undefined) return false
  if (LOOPBACK_NAMES.has(name)) return true
  const app = appUrlHost(appUrl)
  return app !== undefined && app === name
}

/**
 * Is this state-changing request same-origin? `Origin`, when sent, must name the host the browser
 * addressed (the `Host` header) or `APP_URL`'s origin; `Sec-Fetch-Site`, when sent, must be
 * `same-origin` or `none`. A request with neither header (curl, scripts) passes this check: it
 * still needs the token or a CSRF token.
 *
 * The request URL is not used: the framework builds it from its bind address (`0.0.0.0` in
 * Docker), not from what the browser asked for.
 *
 * @example
 * sameOrigin(new Request('http://0.0.0.0:3002/x', { method: 'POST', headers: { host: 'localhost:3002', origin: 'http://localhost:3002' } }), undefined) // true
 */
export function sameOrigin(request: Request, appUrl: string | undefined): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) {
    const value = site.trim().toLowerCase()
    if (value !== 'same-origin' && value !== 'none') return false
  }
  const origin = request.headers.get('origin')
  if (origin === null) return true
  if (!URL.canParse(origin)) return false
  const parsed = new URL(origin)
  const host = request.headers.get('host')?.trim().toLowerCase()
  if (host !== undefined && host !== '' && parsed.host.toLowerCase() === host) return true
  const app = appUrl?.trim()
  return app !== undefined && URL.canParse(app) && new URL(app).origin === parsed.origin
}
