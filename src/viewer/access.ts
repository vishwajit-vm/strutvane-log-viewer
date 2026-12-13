/**
 * Who may open the log viewer (RFC-0004 §6). Logs are sensitive even after redaction (ids, routes,
 * error messages, timing), and one app's log files hold **every tenant's** records, so access is
 * **closed by default** and checked on every request.
 *
 * Decision order:
 *
 * 1. **IP allow-list** (optional, all modes): a client outside it gets a 404.
 * 2. **`authorize(request, { actor, ip, permissions })`** (if provided) is the only rule: the gate
 *    the app grants. Only a literal `true` allows; `false`, anything else or a thrown error hides
 *    the viewer (404). Inside a Strutvane app `actor` is the signed-in user that `@strutvane/auth`
 *    (or any identity provider on the `http.onRequest` hook) resolved. Use {@link platformGate}:
 *    it admits only **platform** actors (no `tenantId`) holding the `system.logs` permission (or,
 *    without a PermissionProvider, a platform `admin` role). A tenant's own `admin` is a tenant
 *    role and never qualifies.
 * 3. **Local development** (`APP_ENV=local`): allowed, so `npm run dev` just works, but only when the
 *    request is addressed to a loopback host (`localhost`, `127.0.0.1` or `[::1]`, any port) in
 *    both the `Host` header and the URL. A page on another site can make a browser send requests
 *    to a local server under its own host name (DNS rebinding); those carry a foreign `Host` and
 *    get a 404. When the peer address is known (`ip`, from the socket), it must also be loopback
 *    (`127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`): a dev server bound to `0.0.0.0` must not open the
 *    viewer to another machine that simply sends `Host: localhost`. When the peer is unknown,
 *    only the host check applies, because some runtimes and adapters don't expose the socket
 *    peer; refusing there would break `npm run dev` while the `Host` check still blocks rebinding.
 * 4. **Viewer token** (`LOG_VIEWER_TOKEN`, at least 16 characters), in every mode, so a dev
 *    server reached through Docker, WSL or a VM (a non-loopback peer) can still be opened: allowed with
 *    `Authorization: Bearer <token>` or a signed session cookie. The cookie (HttpOnly,
 *    SameSite=Strict, 8 h) comes from `POST <basePath>/login` with the token in the body (the page
 *    shows a sign-in form). The token is never read from the URL: query strings end up in browser
 *    history, proxy logs and `Referer` headers.
 * 5. **Otherwise the viewer doesn't exist** (404), so production is safe even if you forget it.
 *
 * Whichever rule opens the viewer, an actor that carries a `tenantId` only ever sees its own
 * tenant's records and can't clear files (the handler enforces it, see `handler.ts`).
 *
 * Secrets are compared in constant time, through SHA-256 digests so their length isn't leaked.
 *
 * @module
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import type { Actor, Permission, PermissionProvider } from '@strutvane/framework/contracts'
import type { Env } from '@strutvane/framework/log'

/** Minimum viewer token length. Shorter tokens are rejected (too easy to guess). */
export const MIN_TOKEN_LENGTH = 16

/** Session cookie name. */
export const SESSION_COOKIE = 'sv_log_viewer_session'

/** How long a viewer session cookie stays valid. */
export const SESSION_TTL_MS: number = 8 * 60 * 60 * 1000

/**
 * The permission {@link platformGate} asks the app's PermissionProvider for. Grant it only to
 * platform roles: the log files hold every tenant's records.
 */
export const LOG_VIEWER_PERMISSION: Permission = 'system.logs'

/** The part of the framework's `PermissionProvider` the viewer uses. */
export type ViewerPermissions = Pick<PermissionProvider, 'can'>

/**
 * What the app knows about the caller when the viewer asks for access.
 *
 * @example
 * const context: ViewerAuthContext = { actor: null, ip: '127.0.0.1' }
 */
export interface ViewerAuthContext {
  /**
   * The signed-in actor, when the app's identity provider resolved one on `http.onRequest`
   * (`@strutvane/auth`); `null` when nobody is signed in or no identity provider runs.
   */
  readonly actor: Actor | null
  /** The socket peer address, when the server knows it (never a forwarded header). */
  readonly ip?: string
  /**
   * The app's PermissionProvider, when one is bound (the provider passes the framework's
   * `PermissionProviderToken`), so a gate can ask `can(actor, 'system.logs')`.
   */
  readonly permissions?: ViewerPermissions
}

/**
 * Your own access rule: the gate the app grants. Return `true` (exactly) to allow the request.
 * Start from {@link platformGate}. A rule that checks only a role name (`roles.includes('admin')`)
 * also admits a tenant's own admin, because tenant roles and platform roles can share a name.
 *
 * @example
 * const operators: AuthorizeFn = (_request, { actor }) =>
 *   actor !== null && actor.tenantId === undefined && actor.roles.includes('operator')
 */
export type AuthorizeFn = (
  request: Request,
  context: ViewerAuthContext,
) => boolean | Promise<boolean>

/** The outcome of an access check. */
export type AccessDecision =
  | { readonly kind: 'allow'; readonly mode: 'authorize' | 'local' | 'token' }
  /** A valid token posted to `<basePath>/login`: set this cookie and redirect. */
  | { readonly kind: 'login'; readonly cookie: string }
  /** Token mode, but no valid credentials: 401. */
  | { readonly kind: 'unauthenticated' }
  /** Pretend the viewer doesn't exist: 404. */
  | { readonly kind: 'hidden' }
  /**
   * The app's `authorize` gate threw. Access is refused (fail closed), but this is a bug in the
   * app, not a "no": the handler reports `error` and answers 500 `internal_error` instead of a
   * silent 404, so a broken gate can't hide the viewer from its own admins without a trace.
   */
  | { readonly kind: 'failed'; readonly error: unknown }

/** Resolved access settings. */
export interface AccessPolicy {
  readonly authorize: AuthorizeFn | undefined
  readonly token: string | undefined
  readonly local: boolean
  /** `undefined` means no IP restriction; an empty configured list resolves to `undefined`. */
  readonly allowList: BlockList | undefined
  readonly cookiePath: string
  readonly now: () => number
}

/** Compare two secrets in constant time (digests first, so different lengths don't leak). */
export function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest()
  const db = createHash('sha256').update(b).digest()
  return timingSafeEqual(da, db) && a.length === b.length
}

/**
 * Build an IP allow-list from addresses and CIDR ranges (`10.0.0.0/8`, `::1`, `fd00::/8`).
 *
 * @throws TypeError on an invalid entry, so a typo can't silently open or close the viewer
 */
export function buildAllowList(entries: readonly string[]): BlockList {
  const list = new BlockList()
  for (const entry of entries) {
    const [address = '', prefix] = entry.trim().split('/')
    const family = isIP(address)
    if (family === 0)
      throw new TypeError(`ipAllowList: "${entry}" is not an IP address or CIDR range`)
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) {
      list.addAddress(address, type)
      continue
    }
    const bits = Number(prefix)
    if (!/^\d{1,3}$/.test(prefix) || bits > (family === 4 ? 32 : 128)) {
      throw new TypeError(`ipAllowList: "${entry}" has an invalid prefix length`)
    }
    list.addSubnet(address, bits, type)
  }
  return list
}

/** Is `ip` in the allow-list? IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`) are unwrapped. */
export function ipAllowed(list: BlockList, ip: string | undefined): boolean {
  if (!ip) return false
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  const family = isIP(plain)
  if (family === 0) return false
  return list.check(plain, family === 4 ? 'ipv4' : 'ipv6')
}

/** `localhost`, `127.0.0.1` or `[::1]`, with an optional port (`:1`–`:65535`). Nothing else. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i

/**
 * Is `host` (a `Host` header or URL host) exactly a loopback name with an optional port? Lookalikes
 * such as `localhost.evil.test`, `127.0.0.1.nip.io` or a trailing dot are rejected.
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false
  const match = LOOPBACK_HOST.exec(host.trim())
  if (!match) return false
  const port = match[1]
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535)
}

/** Is the request addressed to a loopback host, in its `Host` header (when sent) and its URL? */
export function addressedToLoopback(request: Request): boolean {
  const header = request.headers.get('host')
  if (header !== null && !isLoopbackHost(header)) return false
  try {
    return isLoopbackHost(new URL(request.url).host)
  } catch {
    return false
  }
}

/** Loopback peers: `127.0.0.0/8` and `::1` (BlockList also matches `::ffff:127.x.x.x`). */
const LOOPBACK_PEERS: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4')
  list.addAddress('::1', 'ipv6')
  return list
})()

/**
 * Is `ip` (a socket peer address) a loopback address: `127.0.0.0/8`, `::1` or an IPv4-mapped
 * `::ffff:127.x.x.x`? Anything that isn't an IP address (empty, a host name) is `false`.
 */
export function isLoopbackAddress(ip: string | null | undefined): boolean {
  if (!ip) return false
  const family = isIP(ip)
  if (family === 0) return false
  return LOOPBACK_PEERS.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * The tenant an actor acts in, or `undefined` for a platform (global) actor. A `tenantId` that is
 * present counts even when it is an empty string: an actor that might belong to a tenant is treated
 * as one (fail closed).
 */
export function actorTenant(actor: Actor | null | undefined): string | undefined {
  if (actor === null || actor === undefined) return undefined
  const tenantId: unknown = actor.tenantId
  return tenantId === undefined || tenantId === null ? undefined : String(tenantId)
}

/** Is `actor` a signed-in platform actor (no tenant)? Anonymous and tenant actors are not. */
export function isPlatformActor(actor: Actor | null | undefined): actor is Actor {
  return actor !== null && actor !== undefined && actorTenant(actor) === undefined
}

/** Options for {@link platformGate}. */
export interface PlatformGateOptions {
  /**
   * Platform roles that may open the viewer when **no** PermissionProvider is bound. Default:
   * `['admin']`. Ignored when a PermissionProvider is bound: then only `system.logs` counts.
   */
  readonly roles?: readonly string[]
}

/**
 * The recommended gate: platform operators only.
 *
 * - Anonymous callers and **every actor with a `tenantId`** (a customer's own `admin` included)
 *   are refused.
 * - With a PermissionProvider (`@strutvane/auth`), a platform actor needs `system.logs`
 *   ({@link LOG_VIEWER_PERMISSION}). A provider that throws refuses (fail closed).
 * - Without one, a platform actor needs one of `roles` (default `admin`).
 *
 * @example
 * app.container.value(LogViewerGateToken, { authorize: platformGate() })
 */
export function platformGate(options: PlatformGateOptions = {}): AuthorizeFn {
  const roles: ReadonlySet<string> = new Set(options.roles ?? ['admin'])
  return async (_request, { actor, permissions }) => {
    if (!isPlatformActor(actor)) return false
    if (permissions !== undefined) {
      const decision = await permissions.can(actor, LOG_VIEWER_PERMISSION, { type: 'system' })
      return decision.allowed === true
    }
    return actor.roles.some((role) => roles.has(role))
  }
}

/** Validate the configured token. A token that's too short is a configuration error. */
export function validateToken(token: string | undefined, source: string): string | undefined {
  if (token === undefined || token === '') return undefined
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new TypeError(`${source} must be at least ${MIN_TOKEN_LENGTH} characters long`)
  }
  return token
}

/** Read the viewer token from the environment. A short token is ignored, so the viewer stays closed. */
export function tokenFromEnv(env: Env, name = 'LOG_VIEWER_TOKEN'): string | undefined {
  try {
    return validateToken(env[name]?.trim(), name)
  } catch {
    return undefined
  }
}

function sign(token: string, expires: number): string {
  return createHmac('sha256', token).update(`strutvane-log-viewer:${expires}`).digest('base64url')
}

/** Create a session cookie value for `token`, valid until `expires` (epoch ms). */
export function sessionValue(token: string, expires: number): string {
  return `${expires}.${sign(token, expires)}`
}

/** Is `value` a valid, unexpired session cookie for `token`? */
export function verifySession(token: string, value: string, nowMs: number): boolean {
  const dot = value.indexOf('.')
  if (dot <= 0) return false
  const expiresText = value.slice(0, dot)
  if (!/^\d{1,16}$/.test(expiresText)) return false
  const expires = Number(expiresText)
  if (expires <= nowMs) return false
  return safeEqual(value.slice(dot + 1), sign(token, expires))
}

/** Read one cookie from a `Cookie` header. */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

/** Build the `Set-Cookie` header for a new session. */
export function sessionCookie(policy: AccessPolicy, token: string, secure: boolean): string {
  const expires = policy.now() + SESSION_TTL_MS
  return [
    `${SESSION_COOKIE}=${sessionValue(token, expires)}`,
    `Path=${policy.cookiePath}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'HttpOnly',
    'SameSite=Strict',
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

/** Who is asking, as {@link decideAccess} hands it to `authorize`. */
export interface AccessSubject {
  readonly actor: Actor | null
  readonly permissions?: ViewerPermissions
}

/**
 * Decide whether `request` may use the viewer.
 *
 * @param loginToken a token posted to `<basePath>/login`, the only way to start a cookie session;
 *   `undefined` for every other request. The URL is never read for a token.
 * @param subject the signed-in actor and the app's PermissionProvider, for `authorize`
 */
export async function decideAccess(
  policy: AccessPolicy,
  request: Request,
  ip: string | undefined,
  loginToken: string | undefined,
  subject: AccessSubject = { actor: null },
): Promise<AccessDecision> {
  if (policy.allowList !== undefined && !ipAllowed(policy.allowList, ip)) return { kind: 'hidden' }

  if (policy.authorize) {
    try {
      const context: ViewerAuthContext = {
        actor: subject.actor,
        ...(ip === undefined ? {} : { ip }),
        ...(subject.permissions === undefined ? {} : { permissions: subject.permissions }),
      }
      return (await policy.authorize(request, context)) === true
        ? { kind: 'allow', mode: 'authorize' }
        : { kind: 'hidden' }
    } catch (error) {
      return { kind: 'failed', error }
    }
  }

  if (policy.local) {
    // Unknown peer: host-only check (see the module docs for why it doesn't fail closed).
    const peerOk = ip === undefined || isLoopbackAddress(ip)
    if (peerOk && addressedToLoopback(request)) return { kind: 'allow', mode: 'local' }
    // Not a loopback request (a dev server in Docker, WSL or a VM): only the token can open it,
    // and a request that presents no credential at all still sees no viewer (404, not 401).
    const presents =
      request.headers.get('authorization')?.toLowerCase().startsWith('bearer ') === true ||
      readCookie(request.headers.get('cookie'), SESSION_COOKIE) !== undefined ||
      loginToken !== undefined
    if (!policy.token || !presents) return { kind: 'hidden' }
  }

  const token = policy.token
  if (!token) return { kind: 'hidden' }

  const auth = request.headers.get('authorization')
  if (auth?.toLowerCase().startsWith('bearer ')) {
    return safeEqual(auth.slice(7).trim(), token)
      ? { kind: 'allow', mode: 'token' }
      : { kind: 'unauthenticated' }
  }

  if (loginToken !== undefined) {
    return safeEqual(loginToken, token)
      ? {
          kind: 'login',
          cookie: sessionCookie(policy, token, new URL(request.url).protocol === 'https:'),
        }
      : { kind: 'unauthenticated' }
  }

  const cookie = readCookie(request.headers.get('cookie'), SESSION_COOKIE)
  if (cookie && verifySession(token, cookie, policy.now())) return { kind: 'allow', mode: 'token' }
  return { kind: 'unauthenticated' }
}
