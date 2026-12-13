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
 * | GET | `/api/session` | CSRF token for state-changing calls |
 * | POST | `/api/clear` | Delete old files (never today's) |
 * | GET | `/login` | Sign-in form for token access |
 * | POST | `/login` | Exchange the token (form or JSON body) for a session cookie |
 *
 * Security: closed by default (see `access.ts`), CSRF + Origin checks on `clear`, Origin checks on
 * `login`, strict CSP with per-response nonces, `no-store` caching, validated parameters (no path
 * traversal), and an audit hook for downloads and clears.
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
import {
  type AccessPolicy,
  type AuthorizeFn,
  actorTenant,
  buildAllowList,
  decideAccess,
  ipAllowed,
  safeEqual,
  tokenFromEnv,
  type ViewerAuthContext,
  type ViewerPermissions,
  validateToken,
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
  /** Viewer token (≥ 16 characters). Default: `LOG_VIEWER_TOKEN`. */
  readonly token?: string
  /**
   * Client IPs or CIDR ranges allowed to reach the viewer (all modes), checked against the socket
   * peer, never a forwarded header. Default: no IP restriction.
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
   * Client IP from the socket (never from forgeable headers), used by `ipAllowList` and, in local
   * mode, required to be a loopback address when given.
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
  /** Does this request belong to the viewer? */
  matches(request: Request): boolean
  /** Does this path (no query string) belong to the viewer? */
  matchesPath(path: string): boolean
  /** Handle a viewer request. Never throws; failures become 500 responses. */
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
  const policy: AccessPolicy = {
    authorize: options.authorize,
    token:
      options.token === undefined
        ? tokenFromEnv(env)
        : validateToken(options.token, 'viewer token'),
    local: (readEnv(env, 'APP_ENV') ?? '').trim().toLowerCase() === 'local',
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

  /** Is this a cross-origin or cross-site browser request (refused on state-changing routes)? */
  const crossOrigin = (request: Request, url: URL): string | undefined => {
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== url.origin) return 'cross-origin request'
    const site = request.headers.get('sec-fetch-site')
    if (site !== null && site !== 'same-origin' && site !== 'none') return 'cross-site request'
    return undefined
  }

  /**
   * `GET|POST /login`. GET shows the form when token access is possible; POST exchanges a token
   * from the body for a session cookie. The URL is never read for a token.
   */
  const login = async (request: Request, url: URL, info: ViewerRequestInfo): Promise<Response> => {
    const subject = {
      actor: info.actor ?? null,
      ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const decision = await decideAccess(policy, request, info.ip, undefined, subject)
      if (decision.kind === 'allow') return respond(303, null, { location: basePath })
      if (decision.kind === 'unauthenticated') return loginPage(200, false)
      if (decision.kind === 'failed') return failed(decision.error, 'authorize')
      // Hidden: still offer the form where only a token can open the viewer (a dev server reached
      // through Docker, WSL or a VM), never where the app's gate or the IP list keeps it closed.
      const offer =
        policy.authorize === undefined &&
        policy.token !== undefined &&
        (policy.allowList === undefined || ipAllowed(policy.allowList, info.ip))
      return offer ? loginPage(200, false) : notFound()
    }
    if (request.method !== 'POST')
      return fail(405, 'method_not_allowed', 'Method not allowed', undefined, {
        allow: 'GET, HEAD, POST',
      })
    if (policy.authorize !== undefined || policy.token === undefined) return notFound()
    if (policy.allowList && !ipAllowed(policy.allowList, info.ip)) return notFound()
    const refused = crossOrigin(request, url)
    if (refused !== undefined) return fail(403, 'forbidden', 'Forbidden', refused)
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
    const decision = await decideAccess(policy, request, info.ip, given, subject)
    if (decision.kind === 'login')
      return respond(303, null, { location: basePath, 'set-cookie': decision.cookie })
    if (decision.kind === 'allow') return respond(303, null, { location: basePath })
    if (decision.kind === 'hidden') return notFound()
    if (decision.kind === 'failed') return failed(decision.error, 'authorize')
    return loginPage(401, true)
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

  const clear = async (request: Request, url: URL, caller: Caller): Promise<Response> => {
    // Files hold every tenant's records: only an unscoped (platform) caller may delete them.
    if (caller.scoped || actorTenant(caller.actor) !== undefined)
      return fail(403, 'forbidden', 'Forbidden', 'scoped viewers cannot clear logs')
    const refused = crossOrigin(request, url)
    if (refused !== undefined) return fail(403, 'forbidden', 'Forbidden', refused)
    const given = request.headers.get('x-csrf-token')
    if (given === null || !safeEqual(given, csrfToken))
      return fail(403, 'forbidden', 'Forbidden', 'missing or invalid CSRF token')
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

  const handle = async (request: Request, info: ViewerRequestInfo): Promise<Response> => {
    const url = new URL(request.url)
    if (!matchesPath(url.pathname)) return notFound()
    const sub = url.pathname.slice(basePath.length) || '/'
    const isPage = sub === '/'
    if (sub === '/login') return login(request, url, info)

    const actor = info.actor ?? null
    const decision = await decideAccess(policy, request, info.ip, undefined, {
      actor,
      ...(info.permissions === undefined ? {} : { permissions: info.permissions }),
    })
    if (decision.kind === 'hidden') return notFound()
    if (decision.kind === 'failed') return failed(decision.error, 'authorize')
    if (decision.kind === 'unauthenticated' && isPage && request.method === 'GET')
      return loginPage(401, false)
    if (decision.kind !== 'allow') {
      return fail(401, 'unauthenticated', 'Unauthorized', 'a valid viewer token is required', {
        'www-authenticate': 'Bearer realm="strutvane-log-viewer"',
      })
    }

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
    ]
    if (!known.includes(sub)) return notFound()
    // Streaming routes hold resources (a tail slot, file handles, an audit entry) until the body
    // is consumed; a HEAD response has no body to consume, so they accept GET only.
    const getOnly = sub === '/api/tail' || sub === '/api/download'
    const allowed = sub === '/api/clear' ? 'POST' : getOnly ? 'GET' : 'GET, HEAD'
    const methodOk =
      sub === '/api/clear' ? request.method === 'POST' : getOnly ? request.method === 'GET' : isGet
    if (!methodOk)
      return fail(405, 'method_not_allowed', 'Method not allowed', undefined, { allow: allowed })

    if (isPage) return page()
    if (sub === '/api/session') return json(200, { csrfToken })
    if (sub === '/api/clear') return clear(request, url, caller)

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
    matchesPath,
    matches: (request) => {
      try {
        return matchesPath(new URL(request.url).pathname)
      } catch {
        return false
      }
    },
    async fetch(request, info = {}) {
      try {
        return await handle(request, info)
      } catch (error) {
        return failed(error, 'request')
      }
    },
  }
}
