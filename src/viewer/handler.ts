/**
 * The log viewer as a framework-agnostic Web handler (RFC-0004 §6). Adapters mount it; it works
 * with anything that speaks `Request`/`Response`.
 *
 * Routes (under `basePath`, default `/_strutvane/logs`):
 *
 * | Method | Path | Purpose |
 * |---|---|---|
 * | GET | `/` | The viewer page |
 * | GET | `/api/files` | Log files, newest first (days only for scoped viewers) |
 * | GET | `/api/records` | Search records, newest first, paged by `cursor` |
 * | GET | `/api/download?day=&format=ndjson\|csv` | Download one day (GET only, no HEAD) |
 * | GET | `/api/tail` | Live tail (Server-Sent Events; GET only, no HEAD) |
 * | GET | `/api/session` | How access was granted, and the CSRF token for state-changing calls |
 * | POST | `/api/clear` | Delete old files (never today's) |
 * | GET | `/login` | Sign-in form for token access (loopback or `APP_URL` host only) |
 * | POST | `/login` | Exchange the token (form or JSON body) for a session cookie |
 * | POST | `/logout` | End a cookie session (CSRF-checked) |
 *
 * Security: closed by default (see `access.ts`); a refused request is the app's own 404 (through
 * {@link ViewerHandler.serve}); CSRF + same-origin checks on `clear`, `logout` and `login`, where
 * "same origin" compares the `Origin` header with the `Host` header the browser used or `APP_URL`,
 * never with the request URL (in Docker that URL carries the bind address `0.0.0.0`, which made
 * every browser sign-in fail in 0.1, D-10); strict CSP with per-response nonces, `no-store`
 * caching, validated parameters (no path traversal), and an audit hook for downloads and clears.
 *
 * **Tenant isolation.** One app's log files hold every tenant's records. Whenever the actor carries
 * a `tenantId` (a customer's own user or admin), the handler narrows every read (records,
 * downloads, tail) to records whose `tenantId` equals the actor's, shows only which days exist
 * (not file names or sizes) and refuses `clear`, whatever `authorize` returned and whether or not
 * `scopeRecords` is configured. `scopeRecords` can only narrow further, never widen.
 *
 * @module
 */
import { createHmac, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import type { Actor } from '@strutvane/framework/contracts'
import {
  clearLogFiles,
  DEFAULT_LOG_BASE,
  dayKeyOf,
  type Env,
  isDayKey,
  isLogBaseName,
  resolveLogPath,
} from '@strutvane/framework/log'
import { compareSecret } from '../token/compare.ts'
import { DEFAULT_TOKEN_ENVIRONMENTS, tokenEnvironmentAllows } from '../token/config.ts'
import { clearSessionCookie, isHttps, readCookies, sessionCookie } from '../token/cookie.ts'
import { sameOrigin, signInHostAllowed } from '../token/host.ts'
import { FailureLimiter } from '../token/limiter.ts'
import { toolSession } from '../token/session.ts'
import {
  type AccessDecision,
  type AccessPolicy,
  type AuthorizeFn,
  actorTenant,
  buildAllowList,
  decideAccess,
  GRACE_MIN_TOKEN_LENGTH,
  ipAllowed,
  isCrossSite,
  localAdmits,
  MIN_TOKEN_LENGTH,
  SESSION_COOKIE,
  TOOL,
  type TokenPolicy,
  trustedProxyCount,
  type ViewerAuthContext,
  type ViewerPermissions,
} from './access.ts'
import { csvHeader, csvRow } from './csv.ts'
import { parseRecordQuery, QueryError, type RecordFilter, type RecordQuery } from './filters.ts'
import {
  accept,
  cleanLine,
  decodeCursor,
  describeFiles,
  readDayLines,
  readPage,
  viewerSanitizer,
} from './store.ts'
import { createTailStream } from './tail.ts'
import { renderLoginPage, renderViewerPage } from './ui.ts'

/** A destructive or sensitive viewer action, reported to `onAudit`. */
export interface ViewerAuditEvent {
  readonly action: 'clear' | 'download'
  readonly time: string
  readonly ip?: string
  /** Who did it: the signed-in actor's id, when there is one. */
  readonly actorId?: string
  /** The actor's tenant, when it has one (its reads were limited to that tenant). */
  readonly tenantId?: string
  /** How access was granted: the app's gate, local development, or the viewer token. */
  readonly mode: 'authorize' | 'local' | 'token'
  /** `true` when the request saw only part of the records (a tenant actor or `scopeRecords`). */
  readonly scoped: boolean
  /** For `clear`: the deleted file names. */
  readonly deleted?: readonly string[]
  /** For `download`: the day downloaded. */
  readonly day?: string
  /** For `download`: `ndjson` or `csv`. */
  readonly format?: 'ndjson' | 'csv'
}

/** Viewer options. Every option is optional; the defaults are safe. */
export interface ViewerOptions {
  /** Log directory. Default: `LOG_PATH` or `storage/logs`, resolved from the working directory. */
  readonly dir?: string
  /**
   * File base names the viewer reads and clears (the file channels in `dir`). Default:
   * `['strutvane']`. Other files in the directory are never shown or deleted.
   */
  readonly bases?: readonly string[]
  /**
   * Channel names and the file base each one writes (the `single` and `daily` channels of
   * `config/logging.ts` that write into `dir`), so a search can be narrowed to one channel
   * (`?channel=payments`). Every base must also be in `bases`. Default: each base is a channel of
   * the same name.
   */
  readonly channels?: Readonly<Record<string, string>>
  /** URL prefix. Default: `/_strutvane/logs`. Letters, digits, `/`, `_` and `-` only. */
  readonly basePath?: string
  /** Your own access rule. When set, it replaces the local/token rules. */
  readonly authorize?: AuthorizeFn
  /**
   * Viewer token. Default: `LOG_VIEWER_TOKEN`. 32 characters or more (RFC-0026 §1); 16–31 still
   * work in 0.2 with a warning (`node strut log-viewer:token` writes a 43-character one), shorter
   * ones are refused: given here, a `TypeError`; from the environment, ignored with a warning.
   */
  readonly token?: string
  /**
   * The `APP_ENV`s in which the token opens the viewer (RFC-0026 §4.5). Default `['local']`.
   *
   * Grace for 0.1 apps: when this is not set and `APP_ENV` is not `local`, the token still works
   * in 0.2 with a warning on every start; from 0.3 it does not. Set it to keep the old behaviour.
   */
  readonly tokenEnvironments?: readonly string[]
  /** `APP_URL`: its host may also show the sign-in form, and its origin counts as same-origin. */
  readonly appUrl?: string
  /**
   * How many proxies the app trusts (`TRUST_PROXY`). Anything but 0 closes local mode. Default:
   * `TRUST_PROXY` from `env`.
   */
  readonly trustedProxies?: number
  /**
   * Called with configuration warnings (a short token, the environments grace). Never receives
   * the token. The provider writes these to the framework logger.
   */
  readonly onWarn?: (message: string, fields?: Record<string, unknown>) => void
  /**
   * Client IPs or CIDR ranges allowed to reach the viewer (all modes), checked against
   * {@link ViewerRequestInfo.ip}. Default: no IP restriction.
   *
   * An **empty list means no IP restriction** (the same as leaving it out), not "nobody": the
   * installer writes `ipAllowList: []` as a placeholder, and the viewer must still open in local
   * mode. It never widens access on its own: the access rules below (your `authorize` gate, local
   * mode on loopback, `LOG_VIEWER_TOKEN`) still decide, and everything else gets a 404. To turn
   * the viewer off, set `enabled: false` (`LOG_VIEWER_ENABLED=false`).
   */
  readonly ipAllowList?: readonly string[]
  /**
   * Narrow which records a request may see, from the signed-in actor (never from a client header:
   * anything the client sends can be forged). Return a filter, or `undefined` for no extra
   * restriction. Scoped requests may not clear logs. A thrown error denies the request.
   *
   * An actor with a `tenantId` is always limited to its own tenant's records first; this filter
   * applies on top of that and can only narrow it.
   *
   * @example
   * scopeRecords: (_request, { actor }) =>
   *   actor?.attrs['region'] === 'eu' ? (record) => record['region'] === 'eu' : undefined
   */
  readonly scopeRecords?: (
    request: Request,
    context: ViewerAuthContext,
  ) => RecordFilter | undefined | Promise<RecordFilter | undefined>
  /**
   * Called after every clear and download, e.g. to write an audit log. Errors are ignored. The
   * provider writes these to the framework logger when the app sets no hook of its own.
   */
  readonly onAudit?: (event: ViewerAuditEvent) => void
  /**
   * Called when something inside the viewer fails: the app's `authorize` gate or `scopeRecords`
   * hook throws, the `onAudit` hook throws, or a request fails unexpectedly. The request is still
   * refused (fail closed), but with a 500 `internal_error` problem, never a silent 404, so a bug
   * can't make the viewer look absent. The provider writes these to the framework logger.
   * Errors thrown by this hook are ignored.
   *
   * @example
   * createViewerHandler({ onError: (error, where) => logger.error('log viewer failed', { where, error }) })
   */
  readonly onError?: (error: unknown, where: ViewerFailurePoint) => void
  /**
   * Maximum concurrent live tails. Default: 5. A slot is released on every way a tail can end
   * (abort, cancel, a consumer that stops reading, the one-hour lifetime), see `createTailStream`.
   */
  readonly maxTails?: number
  /** Live tail poll interval. Default: 1,000 ms. */
  readonly tailPollMs?: number
  /** Live tail keep-alive interval. Default: 15,000 ms. */
  readonly heartbeatMs?: number
  /** Lines examined per search request before returning a cursor. Default: 100,000. */
  readonly maxScanLines?: number
  /** Environment to read (`APP_ENV`, `LOG_PATH`, `LOG_VIEWER_TOKEN`). Default: `process.env`. */
  readonly env?: Env
  /** Clock, for tests. */
  readonly now?: () => number
}

/** Facts a `Request` can't carry. */
export interface ViewerRequestInfo {
  /**
   * The client address, used by `ipAllowList`, the failure limit and local mode (which requires a
   * loopback address and refuses when it is missing). Standalone adapters pass the socket peer;
   * the provider passes the framework's client address, which is the socket peer unless the app
   * trusts proxies (`TRUST_PROXY`), when it comes from their forwarding headers (and local mode is
   * closed). Set `TRUST_PROXY` only behind proxies you run.
   */
  readonly ip?: string
  /**
   * The signed-in actor, when the app resolved one (passed to `authorize` and `scopeRecords`, and
   * used for tenant isolation). The provider fills it from the `http.onRequest` payload after
   * `@strutvane/auth` identified the caller.
   */
  readonly actor?: Actor | null
  /** The app's PermissionProvider, passed to `authorize` (see `platformGate`). */
  readonly permissions?: ViewerPermissions
}

/** The mounted viewer. */
export interface ViewerHandler {
  readonly basePath: string
  /** Can `LOG_VIEWER_TOKEN` open the viewer here (a token in force and no gate bound)? */
  readonly tokenAccess: boolean
  /** Does this request belong to the viewer? */
  matches(request: Request): boolean
  /** Does this path (no query string) belong to the viewer? */
  matchesPath(path: string): boolean
  /**
   * Handle a viewer request: `undefined` when the viewer must look absent, so the host app answers
   * with its own 404 (byte for byte the answer for a path it doesn't have). Never throws.
   */
  serve(request: Request, info?: ViewerRequestInfo): Promise<Response | undefined>
  /** {@link serve} with a plain `404 Not Found` for adapters that have no 404 of their own. */
  fetch(request: Request, info?: ViewerRequestInfo): Promise<Response>
}

const BASE_PATH = /^\/[A-Za-z0-9/_-]*$/
const MAX_BODY_BYTES = 4096
const MAX_LIMIT = 500

/**
 * The stable, lowercase `snake_case` problem codes the viewer answers with (RFC-0003). Shared
 * framework codes where one fits; `invalid_query`, `invalid_body`, `method_not_allowed` and
 * `unsupported_media_type` are the viewer's own.
 */
/** Where an internal failure happened, as {@link ViewerOptions.onError} receives it. */
export type ViewerFailurePoint = 'authorize' | 'scope' | 'audit' | 'request'

export type ViewerProblemCode =
  | 'invalid_query'
  | 'invalid_body'
  | 'unauthenticated'
  | 'forbidden'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'rate_limited'
  | 'internal_error'

function problem(
  status: number,
  code: ViewerProblemCode,
  title: string,
  detail?: string,
): { status: number; body: Record<string, unknown> } {
  return {
    status,
    body: {
      type: 'about:blank',
      title,
      status,
      code,
      ...(detail === undefined ? {} : { detail }),
    },
  }
}

const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy':
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
})

function respond(
  status: number,
  body: BodyInit | null,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers: { ...BASE_HEADERS, ...headers } })
}

function json(status: number, value: unknown, headers: Record<string, string> = {}): Response {
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return respond(status, JSON.stringify(value), { 'content-type': type, ...headers })
}

function fail(
  status: number,
  code: ViewerProblemCode,
  title: string,
  detail?: string,
  headers: Record<string, string> = {},
): Response {
  const p = problem(status, code, title, detail)
  return json(p.status, p.body, headers)
}

const notFound = (): Response =>
  respond(404, 'Not Found', { 'content-type': 'text/plain; charset=utf-8' })

/** A refusal: the viewer looks absent (the app's 404 through `serve`). */
const HIDDEN = undefined

/** Pick the token: an explicit option first, then `LOG_VIEWER_TOKEN`; trimmed, empty is none. */
function chooseToken(
  given: string | undefined,
  env: Env,
  warn: (message: string, fields?: Record<string, unknown>) => void,
): string | undefined {
  if (given !== undefined) {
    if (given.length < GRACE_MIN_TOKEN_LENGTH)
      throw new TypeError(
        `viewer token must be at least ${MIN_TOKEN_LENGTH} characters: run node strut log-viewer:token for a random one`,
      )
    if (given.length < MIN_TOKEN_LENGTH)
      warn('log-viewer: the viewer token is shorter than 32 characters', {
        hint: 'still accepted in 0.2, refused from 0.3: run node strut log-viewer:token',
      })
    return given
  }
  const fromEnv = (env['LOG_VIEWER_TOKEN'] ?? '').trim()
  if (fromEnv === '') return undefined
  if (fromEnv.length < GRACE_MIN_TOKEN_LENGTH) {
    warn('log-viewer: LOG_VIEWER_TOKEN is too short and is ignored', {
      hint: `use at least ${MIN_TOKEN_LENGTH} characters: run node strut log-viewer:token`,
    })
    return undefined
  }
  if (fromEnv.length < MIN_TOKEN_LENGTH)
    warn('log-viewer: LOG_VIEWER_TOKEN is shorter than 32 characters', {
      hint: 'still accepted in 0.2, refused from 0.3: run node strut log-viewer:token',
    })
  return fromEnv
}

/** Read a request body up to `max` bytes, or `undefined` if it is larger. */
async function readBody(request: Request, max: number): Promise<string | undefined> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > max) return undefined
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read one environment variable. */
function readEnv(env: Env, name: string): string | undefined {
  return env[name]
}

interface ClearBody {
  readonly confirm?: unknown
  readonly before?: unknown
}

/** Who made a request that was let in, for the audit hook. */
interface Caller {
  readonly ip: string | undefined
  readonly actor: Actor | null
  readonly mode: 'authorize' | 'local' | 'token'
  readonly scoped: boolean
}

/** The audit fields that describe the caller. */
function callerFields(
  caller: Caller,
): Pick<ViewerAuditEvent, 'ip' | 'actorId' | 'tenantId' | 'mode' | 'scoped'> {
  const tenantId = actorTenant(caller.actor)
  return {
    mode: caller.mode,
    scoped: caller.scoped,
    ...(caller.ip === undefined ? {} : { ip: caller.ip }),
    ...(caller.actor === null ? {} : { actorId: caller.actor.id }),
    ...(tenantId === undefined ? {} : { tenantId }),
  }
}

/**
 * The record scope for a request: the actor's tenant first (when it has one), then the app's own
 * `scopeRecords` filter on top. A record passes only when every part accepts it, so the app's
 * filter can narrow the tenant scope but never widen it.
 */
function combineScopes(
  tenantId: string | undefined,
  custom: RecordFilter | undefined,
): RecordFilter | undefined {
  if (tenantId === undefined) return custom
  const ownTenant: RecordFilter = (record) => record.tenantId === tenantId
  if (custom === undefined) return ownTenant
  return (record) => ownTenant(record) && custom(record) === true
}

/**
 * Read the token from a `POST /login` body: an HTML form (`token=…`) or JSON (`{"token":"…"}`).
 * `undefined` when the body has no usable token.
 */
function loginTokenFrom(contentType: string, text: string): string | undefined {
  let value: unknown
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    value = new URLSearchParams(text).get('token')
  } else if (contentType.startsWith('application/json')) {
    try {
      const parsed: unknown = JSON.parse(text)
      value =
        typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'token') : undefined
    } catch {
      return undefined
    }
  }
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Create the log viewer handler.
 *
 * @example
 * const viewer = createViewerHandler({ authorize: platformGate() })
 * // in any Web-standard server:
 * if (viewer.matches(request)) return viewer.fetch(request, { ip })
 *
 * @throws TypeError on an invalid `basePath`, `token` or `ipAllowList` entry
 */
export function createViewerHandler(options: ViewerOptions = {}): ViewerHandler {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const basePath = (options.basePath ?? '/_strutvane/logs').replace(/\/+$/, '') || '/'
  if (!BASE_PATH.test(basePath) || basePath === '/' || basePath.includes('//')) {
    throw new TypeError(
      `viewer basePath "${basePath}" is invalid: use a path like /_strutvane/logs`,
    )
  }
  const dir = resolve(options.dir ?? resolveLogPath(env))
  const bases: ReadonlySet<string> = new Set(options.bases ?? [DEFAULT_LOG_BASE])
  for (const base of bases) {
    if (!isLogBaseName(base))
      throw new TypeError(`invalid viewer base name "${base}": use letters, digits and _`)
  }
  const channelBases = new Map<string, string>()
  for (const [channel, base] of Object.entries(options.channels ?? {})) {
    if (!bases.has(base))
      throw new TypeError(
        `viewer channel "${channel}" writes "${base}", which is not one of the viewer bases`,
      )
    channelBases.set(channel, base)
  }
  if (channelBases.size === 0) for (const base of bases) channelBases.set(base, base)
  /** The bases a request reads: one channel's (`?channel=`), or all of them. */
  const basesFor = (url: URL): ReadonlySet<string> => {
    const channel = url.searchParams.get('channel')
    if (channel === null || channel === '') return bases
    const base = channelBases.get(channel)
    if (base === undefined) throw new QueryError(`unknown channel "${channel.slice(0, 64)}"`)
    return new Set([base])
  }
  const maxTails = options.maxTails ?? 5
  if (!Number.isInteger(maxTails) || maxTails < 0)
    throw new RangeError('maxTails must be a non-negative integer')
  const warn = (message: string, fields?: Record<string, unknown>): void => {
    try {
      options.onWarn?.(message, fields)
    } catch {
      // A warning hook must not stop the viewer.
    }
  }
  const appEnv = (readEnv(env, 'APP_ENV') ?? '').trim().toLowerCase()
  const token = chooseToken(options.token, env, warn)
  let tokenPolicy: TokenPolicy | undefined
  if (token !== undefined) {
    const listed = options.tokenEnvironments
    if (listed !== undefined) {
      if (tokenEnvironmentAllows(listed, appEnv)) {
        if (appEnv === 'production')
          warn('log-viewer: LOG_VIEWER_TOKEN opens the log viewer in production', {
            hint: 'prefer a gate (platformGate()) and sign-in; keep the token long and rotate it',
          })
      } else
        warn('log-viewer: LOG_VIEWER_TOKEN is not used in this APP_ENV', {
          appEnv,
          hint: 'token.environments in config/log-viewer.ts lists where it applies',
        })
    } else if (appEnv === 'production')
      // No grace in production: a token generated or rotated into a copied .env must not open
      // every tenant's logs there just because the 0.1 config lists no environments.
      warn(
        'log-viewer: LOG_VIEWER_TOKEN is not used in production unless token.environments lists it',
        {
          hint: "add token: { environments: ['production'] } to config/log-viewer.ts only if you mean it; prefer a gate (platformGate())",
        },
      )
    else if (!tokenEnvironmentAllows(DEFAULT_TOKEN_ENVIRONMENTS, appEnv))
      warn('log-viewer: LOG_VIEWER_TOKEN opens the viewer outside APP_ENV=local', {
        appEnv,
        hint: `from 0.3 it only works where token.environments lists it (default ${JSON.stringify(DEFAULT_TOKEN_ENVIRONMENTS)}); add token: { environments: ['${appEnv || 'local'}'] } to config/log-viewer.ts to keep this`,
      })
    const graced = listed === undefined && appEnv !== 'production'
    if (graced || (listed !== undefined && tokenEnvironmentAllows(listed, appEnv)))
      tokenPolicy = {
        token,
        sessions: toolSession(TOOL, token),
        limiter: new FailureLimiter({ now }),
      }
  }
  const policy: AccessPolicy = {
    authorize: options.authorize,
    token: tokenPolicy,
    local: appEnv === 'local',
    trustedProxies:
      options.trustedProxies ?? trustedProxyCount(undefined, readEnv(env, 'TRUST_PROXY')),
    // An empty list is "no IP restriction" (see `ipAllowList`), never "deny everyone".
    allowList:
      options.ipAllowList !== undefined && options.ipAllowList.length > 0
        ? buildAllowList(options.ipAllowList)
        : undefined,
    cookiePath: basePath,
    now,
  }
  // CSRF token: random per handler instance, readable only by an authorised same-origin page.
  const csrfToken = createHmac('sha256', randomBytes(32))
    .update('strutvane-log-viewer-csrf')
    .digest('base64url')
  let activeTails = 0

  const matchesPath = (path: string): boolean =>
    path === basePath || path.startsWith(`${basePath}/`)

  /** Report an internal failure. A throwing reporter must not break the viewer either. */
  const report = (error: unknown, where: ViewerFailurePoint): void => {
    try {
      options.onError?.(error, where)
    } catch {
      // Nothing left to tell: the reporter itself failed.
    }
  }

  /** A refused request whose cause is a bug, not a "no": 500 with a stable code, and reported. */
  const failed = (error: unknown, where: ViewerFailurePoint): Response => {
    report(error, where)
    return fail(500, 'internal_error', 'Internal Server Error')
  }

  const audit = (event: ViewerAuditEvent): void => {
    try {
      options.onAudit?.(event)
    } catch (error) {
      // An audit hook must not break the viewer, but its failure is reported.
      report(error, 'audit')
    }
  }

  /** The sign-in form for token access. Its CSP lets the form post to this origin only. */
  const loginPage = (status: number, error: boolean): Response => {
    const nonce = randomBytes(18).toString('base64')
    return respond(status, renderLoginPage({ nonce, basePath, error }), {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': [
        "default-src 'none'",
        `style-src 'nonce-${nonce}'`,
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    })
  }

  const subjectOf = (info: ViewerRequestInfo) => ({
    actor: info.actor ?? null,
    ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
  })

  /** 429 for an address over the failure limit (RFC-0026 §5). */
  const limited = (retryAfter: number): Response =>
    fail(
      429,
      'rate_limited',
      'Too many attempts',
      `too many wrong viewer tokens from this address: try again in ${retryAfter} s`,
      { 'retry-after': String(retryAfter) },
    )

  /**
   * Can this request use the sign-in form? Only where a token can open the viewer at all: no gate
   * bound, a token in force here, the IP allowed, and the `Host` a loopback name or `APP_URL`'s
   * host (a scanner reaching the published port by IP, or a rebinding name, never sees it).
   */
  const signInOffered = (request: Request, info: ViewerRequestInfo): boolean =>
    !isCrossSite(request) &&
    policy.authorize === undefined &&
    policy.token !== undefined &&
    (policy.allowList === undefined || ipAllowed(policy.allowList, info.ip)) &&
    signInHostAllowed(request, options.appUrl)

  /**
   * `GET|POST /login`. GET shows the form; POST exchanges a token from the body for a session
   * cookie. The URL is never read for a token. Where the form is not offered: the app's 404.
   */
  const login = async (
    request: Request,
    info: ViewerRequestInfo,
  ): Promise<Response | undefined> => {
    if (!signInOffered(request, info)) return HIDDEN
    const access = policy.token
    if (access === undefined) return HIDDEN
    const secure = isHttps(request, options.appUrl)
    if (request.method === 'GET' || request.method === 'HEAD') {
      if (localAdmits(policy, request, info.ip)) return respond(303, null, { location: basePath })
      const response = loginPage(200, false)
      // A stale cookie (expired, rotated token) can't be cleared on the app's 404, so the form does.
      const stale = readCookies(request.headers.get('cookie'), SESSION_COOKIE).some(
        (value) => !access.sessions.verify(value, now()),
      )
      if (stale)
        response.headers.append('set-cookie', clearSessionCookie(SESSION_COOKIE, basePath, secure))
      return response
    }
    if (request.method !== 'POST')
      return fail(405, 'method_not_allowed', 'Method not allowed', undefined, {
        allow: 'GET, HEAD, POST',
      })
    // Login CSRF: a sign-in posted from another site would put the victim in the attacker's session.
    if (!sameOrigin(request, options.appUrl))
      return fail(403, 'forbidden', 'Forbidden', 'cross-origin request')
    const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
    if (
      !contentType.startsWith('application/x-www-form-urlencoded') &&
      !contentType.startsWith('application/json')
    )
      return fail(
        415,
        'unsupported_media_type',
        'Unsupported media type',
        'send application/x-www-form-urlencoded or application/json',
      )
    const text = await readBody(request, MAX_BODY_BYTES)
    if (text === undefined) return fail(413, 'payload_too_large', 'Payload too large')
    const given = loginTokenFrom(contentType, text)
    if (given === undefined) return loginPage(400, true)
    const wait = access.limiter.blocked(info.ip)
    if (wait !== undefined) return limited(wait)
    if (!compareSecret(given, access.token)) {
      access.limiter.fail(info.ip)
      return loginPage(401, true)
    }
    return respond(303, null, {
      location: basePath,
      'set-cookie': sessionCookie(SESSION_COOKIE, access.sessions.issue(now()), basePath, secure),
    })
  }

  /**
   * The CSRF token this caller must send on `clear` and `logout`: derived from its session cookie
   * (each sign-in gets its own), `null` for a bearer client (a header a browser never adds on its
   * own), and the per-process token for the gate and local mode.
   */
  const csrfFor = (decision: AccessDecision & { kind: 'allow' }): string | null => {
    if (decision.mode !== 'token') return csrfToken
    if (decision.session === undefined) return null
    return policy.token?.sessions.csrf(decision.session) ?? null
  }

  /** Check `X-CSRF-Token` (and the origin) on a state-changing call; a refusal, or `undefined`. */
  const csrfRefusal = (
    request: Request,
    decision: AccessDecision & { kind: 'allow' },
  ): Response | undefined => {
    if (!sameOrigin(request, options.appUrl))
      return fail(403, 'forbidden', 'Forbidden', 'cross-origin request')
    const expected = csrfFor(decision)
    if (expected === null) return undefined
    const given = request.headers.get('x-csrf-token')
    if (given === null || !compareSecret(given, expected))
      return fail(403, 'forbidden', 'Forbidden', 'missing or invalid CSRF token')
    return undefined
  }

  const page = (): Response => {
    const nonce = randomBytes(18).toString('base64')
    return respond(200, renderViewerPage({ nonce, basePath }), {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "img-src 'self' data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    })
  }

  /**
   * The file list. A scoped viewer (e.g. one tenant) sees only which days exist: file names, sizes
   * and modification times describe everyone's activity, not just its own records.
   */
  const files = async (selected: ReadonlySet<string>, scoped: boolean): Promise<Response> => {
    const all = await describeFiles(dir, selected)
    const channels = [...channelBases.keys()]
    if (!scoped) return json(200, { files: all, channels })
    const days = [...new Set(all.map((f) => f.day))]
    return json(200, { files: days.map((day) => ({ day })), channels, scoped: true })
  }

  const records = async (
    url: URL,
    selected: ReadonlySet<string>,
    query: RecordQuery,
    scope: RecordFilter | undefined,
  ): Promise<Response> => {
    const limitText = url.searchParams.get('limit')
    const limit = limitText === null ? 100 : Number(limitText)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return fail(
        400,
        'invalid_query',
        'Invalid query',
        `limit must be an integer from 1 to ${MAX_LIMIT}`,
      )
    }
    const cursorText = url.searchParams.get('cursor')
    const cursor = cursorText === null ? undefined : decodeCursor(cursorText)
    if (cursorText !== null && cursor === undefined)
      return fail(400, 'invalid_query', 'Invalid query', 'cursor is invalid')
    const result = await readPage({
      dir,
      bases: selected,
      query,
      scope,
      limit,
      cursor,
      ...(options.maxScanLines === undefined ? {} : { maxScanLines: options.maxScanLines }),
    })
    return json(200, result)
  }

  const download = (
    url: URL,
    selected: ReadonlySet<string>,
    query: RecordQuery,
    scope: RecordFilter | undefined,
    caller: Caller,
  ): Response => {
    const day = url.searchParams.get('day') ?? ''
    if (!isDayKey(day))
      return fail(400, 'invalid_query', 'Invalid query', 'day must be a date like 2026-11-14')
    const format = url.searchParams.get('format') ?? 'ndjson'
    if (format !== 'ndjson' && format !== 'csv')
      return fail(400, 'invalid_query', 'Invalid query', 'format must be ndjson or csv')
    const encoder = new TextEncoder()
    const lines = readDayLines(dir, day, selected)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (format === 'csv') controller.enqueue(encoder.encode(csvHeader()))
      },
      async pull(controller) {
        // Emit in chunks of up to ~64 KB to keep memory flat.
        let out = ''
        while (out.length < 65_536) {
          const next = await lines.next()
          if (next.done) {
            if (out) controller.enqueue(encoder.encode(out))
            controller.close()
            return
          }
          const clean = cleanLine(next.value, viewerSanitizer)
          if (!clean || !accept(clean, query, scope)) continue
          out += format === 'csv' ? csvRow(clean.record) : `${clean.json}\n`
        }
        controller.enqueue(encoder.encode(out))
      },
      async cancel() {
        await lines.return(undefined)
      },
    })
    audit({
      action: 'download',
      time: new Date(now()).toISOString(),
      day,
      format,
      ...callerFields(caller),
    })
    return respond(200, stream, {
      'content-type':
        format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="logs-${day}.${format}"`,
    })
  }

  const tail = (
    request: Request,
    selected: ReadonlySet<string>,
    query: RecordQuery,
    scope: RecordFilter | undefined,
  ): Response => {
    if (activeTails >= maxTails) {
      return fail(
        429,
        'rate_limited',
        'Too many live tails',
        `at most ${maxTails} live tails may run at once`,
        {
          'retry-after': '10',
        },
      )
    }
    activeTails++
    // Release exactly once, whichever path ends the tail (including a throw right here).
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      activeTails--
    }
    try {
      const stream = createTailStream({
        dir,
        bases: selected,
        query,
        scope,
        signal: request.signal,
        ...(options.tailPollMs === undefined ? {} : { pollMs: options.tailPollMs }),
        ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
        onClose: release,
      })
      return respond(200, stream, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      })
    } catch (error) {
      release()
      throw error
    }
  }

  const clear = async (
    request: Request,
    decision: AccessDecision & { kind: 'allow' },
    caller: Caller,
  ): Promise<Response> => {
    // Files hold every tenant's records: only an unscoped (platform) caller may delete them.
    if (caller.scoped || actorTenant(caller.actor) !== undefined)
      return fail(403, 'forbidden', 'Forbidden', 'scoped viewers cannot clear logs')
    const refused = csrfRefusal(request, decision)
    if (refused !== undefined) return refused
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return fail(415, 'unsupported_media_type', 'Unsupported media type', 'send application/json')
    }
    const text = await readBody(request, MAX_BODY_BYTES)
    if (text === undefined) return fail(413, 'payload_too_large', 'Payload too large')
    let body: ClearBody
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw new Error('not an object')
      body = parsed
    } catch {
      return fail(400, 'invalid_body', 'Invalid body', 'body must be a JSON object')
    }
    if (body.confirm !== 'DELETE')
      return fail(400, 'invalid_body', 'Invalid body', 'confirm must be "DELETE"')
    const today = dayKeyOf(now())
    let before = today
    if (body.before !== undefined) {
      if (typeof body.before !== 'string' || !isDayKey(body.before)) {
        return fail(400, 'invalid_body', 'Invalid body', 'before must be a date like 2026-11-14')
      }
      // Today's files are never deleted: active writers append to them.
      if (body.before < today) before = body.before
    }
    // The newest file of every writer stream is never deleted either (it may be live).
    const { deleted } = await clearLogFiles(dir, { before, bases })
    audit({
      action: 'clear',
      time: new Date(now()).toISOString(),
      deleted,
      ...callerFields(caller),
    })
    return json(200, { deleted })
  }

  const handle = async (
    request: Request,
    info: ViewerRequestInfo,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url)
    if (!matchesPath(url.pathname)) return HIDDEN
    const sub = url.pathname.slice(basePath.length) || '/'
    const isPage = sub === '/'
    if (sub === '/login') return login(request, info)

    const actor = info.actor ?? null
    const decision = await decideAccess(policy, request, info.ip, subjectOf(info))
    if (decision.kind === 'hidden') return HIDDEN
    if (decision.kind === 'failed') return failed(decision.error, 'authorize')
    if (decision.kind === 'limited') return limited(decision.retryAfter)

    // Tenant isolation first (from the signed-in actor, never from the client), then the app's
    // own narrowing. A scope hook that throws refuses the request (fail closed) with a reported 500.
    let scope: RecordFilter | undefined
    try {
      const context: ViewerAuthContext = {
        actor,
        ...(info.ip === undefined ? {} : { ip: info.ip }),
        ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
      }
      scope = combineScopes(actorTenant(actor), await options.scopeRecords?.(request, context))
    } catch (error) {
      return failed(error, 'scope')
    }
    const caller: Caller = { ip: info.ip, actor, mode: decision.mode, scoped: scope !== undefined }

    const isGet = request.method === 'GET' || request.method === 'HEAD'
    const known = [
      '/',
      '/api/files',
      '/api/records',
      '/api/download',
      '/api/tail',
      '/api/session',
      '/api/clear',
      '/logout',
    ]
    if (!known.includes(sub)) return HIDDEN
    // Streaming routes hold resources (a tail slot, file handles, an audit entry) until the body
    // is consumed; a HEAD response has no body to consume, so they accept GET only.
    const getOnly = sub === '/api/tail' || sub === '/api/download'
    const postOnly = sub === '/api/clear' || sub === '/logout'
    const allowed = postOnly ? 'POST' : getOnly ? 'GET' : 'GET, HEAD'
    const methodOk = postOnly
      ? request.method === 'POST'
      : getOnly
        ? request.method === 'GET'
        : isGet
    if (!methodOk)
      return fail(405, 'method_not_allowed', 'Method not allowed', undefined, { allow: allowed })

    if (isPage) return page()
    if (sub === '/api/session')
      return json(200, {
        mode:
          decision.mode === 'token' && decision.session === undefined ? 'bearer' : decision.mode,
        csrfToken: csrfFor(decision),
      })
    if (sub === '/logout') {
      const refused = csrfRefusal(request, decision)
      if (refused !== undefined) return refused
      return respond(204, null, {
        'set-cookie': clearSessionCookie(
          SESSION_COOKIE,
          basePath,
          isHttps(request, options.appUrl),
        ),
      })
    }
    if (sub === '/api/clear') return clear(request, decision, caller)

    let query: RecordQuery
    let selected: ReadonlySet<string>
    try {
      selected = basesFor(url)
      if (sub === '/api/files') return files(selected, scope !== undefined)
      query = parseRecordQuery(url.searchParams)
    } catch (error) {
      if (error instanceof QueryError)
        return fail(400, 'invalid_query', 'Invalid query', error.message)
      throw error
    }
    if (sub === '/api/records') return records(url, selected, query, scope)
    if (sub === '/api/download') return download(url, selected, query, scope, caller)
    return tail(request, selected, query, scope)
  }

  return {
    basePath,
    tokenAccess: policy.authorize === undefined && policy.token !== undefined,
    matchesPath,
    matches: (request) => {
      try {
        return matchesPath(new URL(request.url).pathname)
      } catch {
        return false
      }
    },
    async serve(request, info = {}) {
      try {
        return await handle(request, info)
      } catch (error) {
        return failed(error, 'request')
      }
    },
    async fetch(request, info = {}) {
      try {
        return (await handle(request, info)) ?? notFound()
      } catch (error) {
        return failed(error, 'request')
      }
    },
  }
}
