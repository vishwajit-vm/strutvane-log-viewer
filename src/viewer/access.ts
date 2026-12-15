/**
 * Who may open the log viewer (RFC-0004 §6, amended by RFC-0026). Logs are sensitive even after
 * redaction (ids, routes, error messages, timing), and one app's log files hold **every tenant's**
 * records, so access is **closed by default** and checked on every request.
 *
 * Decision order (RFC-0026 §4; the first rule that applies decides):
 *
 * 1. **Cross-site browser request** (`Sec-Fetch-Site` present and not `same-origin`/`none`):
 *    refused, for reads too.
 * 2. **IP allow-list** (optional, all modes): a client outside it is refused.
 * 3. **`authorize(request, { actor, ip, permissions })`** (the gate the app grants) is the only
 *    rule when it is set: only a literal `true` allows; `false` or anything else refuses; a thrown
 *    error is a reported 500 (see `failed`). A token is ignored while a gate is bound. Use
 *    {@link platformGate}: **platform** actors (no `tenantId`) with `system.logs` (or, without a
 *    PermissionProvider, a platform `admin` role). A tenant's own `admin` never qualifies.
 * 4. **Local mode** (aligned with the inspector's): `APP_ENV=local`, no trusted proxies
 *    (`TRUST_PROXY` 0), no forwarding headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`),
 *    a **known** loopback peer address (an unknown peer is refused: 0.1 admitted it on the `Host`
 *    check alone, so a tunnel on the same machine forwarding `Host: localhost` opened it), and a
 *    loopback name in both the `Host` header (a missing one refuses) and the URL.
 * 5. **Viewer token** (`LOG_VIEWER_TOKEN`), only in `token.environments` (default `['local']`):
 *    `Authorization: Bearer <token>`, or the `sv_log_viewer_session` cookie from
 *    `POST <basePath>/login`. The token is never read from the URL. Wrong presentations count
 *    towards a limit of 10 a minute per client address; over it, new presentations get a 429
 *    before any compare.
 * 6. **Otherwise refused.**
 *
 * "Refused" is always a 404 (the app's own, through the provider): missing, wrong and expired
 * credentials can't be told from a path that doesn't exist. Only `POST /login` with a wrong token
 * answers 401 (the form again), because the form is only reachable where token access is possible.
 *
 * Whichever rule opens the viewer, an actor that carries a `tenantId` only ever sees its own
 * tenant's records and can't clear files (the handler enforces it, see `handler.ts`).
 *
 * Secrets are compared in constant time, through SHA-256 digests so their length isn't leaked.
 *
 * @module
 */
import { BlockList, isIP } from 'node:net'
import type { Actor, Permission, PermissionProvider } from '@strutvane/framework/contracts'
import { readBearer } from '../token/bearer.ts'
import { compareSecret } from '../token/compare.ts'
import { MIN_TOKEN_LENGTH } from '../token/config.ts'
import { readCookies } from '../token/cookie.ts'
import type { FailureLimiter } from '../token/limiter.ts'
import { SESSION_TTL_MS, type ToolSession } from '../token/session.ts'

export { MIN_TOKEN_LENGTH, SESSION_TTL_MS }

/**
 * The shortest token still accepted during the one-minor grace of RFC-0026 §1: 16–31 characters
 * work in 0.2 with a boot warning (`node strut log-viewer:token` makes a 43-character one) and
 * are refused from 0.3, like anything under 16 today.
 */
export const GRACE_MIN_TOKEN_LENGTH = 16

/** Session cookie name. */
export const SESSION_COOKIE = 'sv_log_viewer_session'

/** The tool name inside the signed cookie and its key (RFC-0026 §2.3). */
export const TOOL = 'log-viewer'

/** Headers that show a request came through a proxy or tunnel (local mode refuses them). */
export const FORWARDING_HEADERS: readonly string[] = Object.freeze([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'via',
])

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
  | {
      readonly kind: 'allow'
      readonly mode: 'authorize' | 'local' | 'token'
      /** For token access: a session cookie (its value, for the CSRF token) or a bearer. */
      readonly session?: string
    }
  /** Pretend the viewer doesn't exist: the app's 404. */
  | { readonly kind: 'hidden' }
  /** Too many wrong tokens from this address: 429 with `Retry-After` (seconds). */
  | { readonly kind: 'limited'; readonly retryAfter: number }
  /**
   * The app's `authorize` gate threw. Access is refused (fail closed), but this is a bug in the
   * app, not a "no": the handler reports `error` and answers 500 `internal_error` instead of a
   * silent 404, so a broken gate can't hide the viewer from its own admins without a trace.
   */
  | { readonly kind: 'failed'; readonly error: unknown }

/** Token access, when it is possible (a token is set and `APP_ENV` is in `token.environments`). */
export interface TokenPolicy {
  readonly token: string
  readonly sessions: ToolSession
  readonly limiter: FailureLimiter
}

/** Resolved access settings. */
export interface AccessPolicy {
  readonly authorize: AuthorizeFn | undefined
  /** Token access, or `undefined` when no token opens anything here. */
  readonly token: TokenPolicy | undefined
  /** `APP_ENV=local`: local mode may apply. */
  readonly local: boolean
  /** Proxies the app trusts (`TRUST_PROXY`); anything but 0 closes local mode. */
  readonly trustedProxies: number
  /** `undefined` means no IP restriction; an empty configured list resolves to `undefined`. */
  readonly allowList: BlockList | undefined
  readonly cookiePath: string
  readonly now: () => number
}

/**
 * Compare two secrets in constant time (digests first, so different lengths don't leak).
 *
 * @deprecated use the shared rule this delegates to (RFC-0026 §3); kept for 0.1 callers.
 */
export function safeEqual(a: string, b: string): boolean {
  return compareSecret(a, b)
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

/**
 * Is the request addressed to a loopback host, in its `Host` header and its URL? A missing `Host`
 * header is not (fail closed, as in the inspector).
 */
export function addressedToLoopback(request: Request): boolean {
  const header = request.headers.get('host')
  if (header === null || !isLoopbackHost(header)) return false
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

/** Does the request carry any {@link FORWARDING_HEADERS}? */
export function isForwarded(request: Request): boolean {
  return FORWARDING_HEADERS.some((name) => request.headers.has(name))
}

/** Did a browser send this request from another site (`Sec-Fetch-Site` not same-origin/none)? */
export function isCrossSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site === null) return false
  const value = site.trim().toLowerCase()
  return value !== 'same-origin' && value !== 'none'
}

/**
 * Local mode (rule 4 in the module docs): the same rules as the inspector's.
 *
 * @example
 * localAdmits(policy, request, '127.0.0.1')
 */
export function localAdmits(
  policy: Pick<AccessPolicy, 'local' | 'trustedProxies'>,
  request: Request,
  ip: string | undefined,
): boolean {
  return (
    policy.local &&
    policy.trustedProxies === 0 &&
    !isForwarded(request) &&
    isLoopbackAddress(ip) &&
    addressedToLoopback(request)
  )
}

/**
 * Read the app's trusted-proxy count from `config('app.trustProxy')` and `TRUST_PROXY`. Anything
 * that isn't a clean 0 counts as "proxies trusted", so local mode closes (fail closed).
 *
 * @example
 * trustedProxyCount(undefined, '1') // 1
 */
export function trustedProxyCount(configured: unknown, env: string | undefined): number {
  const read = (value: unknown): number => {
    if (value === undefined || value === null || value === '' || value === false) return 0
    const n = typeof value === 'number' ? value : Number(String(value).trim())
    return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : 1
  }
  return Math.max(read(configured), read(env))
}

/** Who is asking, as {@link decideAccess} hands it to `authorize`. */
export interface AccessSubject {
  readonly actor: Actor | null
  readonly permissions?: ViewerPermissions
}

/**
 * Decide whether `request` may use the viewer (the order in the module docs). The URL is never
 * read for a token; `POST /login` is handled by the handler, not here.
 *
 * @param subject the signed-in actor and the app's PermissionProvider, for `authorize`
 *
 * @example
 * const decision = await decideAccess(policy, request, '127.0.0.1')
 */
export async function decideAccess(
  policy: AccessPolicy,
  request: Request,
  ip: string | undefined,
  subject: AccessSubject = { actor: null },
): Promise<AccessDecision> {
  if (isCrossSite(request)) return { kind: 'hidden' }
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

  if (localAdmits(policy, request, ip)) return { kind: 'allow', mode: 'local' }

  const access = policy.token
  if (access === undefined) return { kind: 'hidden' }
  const bearer = readBearer(request)
  if (bearer !== undefined) {
    const wait = access.limiter.blocked(ip)
    if (wait !== undefined) return { kind: 'limited', retryAfter: wait }
    if (compareSecret(bearer, access.token)) return { kind: 'allow', mode: 'token' }
    access.limiter.fail(ip)
    return { kind: 'hidden' }
  }
  // A stale cookie (expired, or signed with a rotated token) is not a failed attempt: a page
  // polling with it must not lock its developer out.
  const now = policy.now()
  for (const value of readCookies(request.headers.get('cookie'), SESSION_COOKIE)) {
    if (access.sessions.verify(value, now)) return { kind: 'allow', mode: 'token', session: value }
  }
  return { kind: 'hidden' }
}
