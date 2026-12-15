/**
 * `@strutvane/log-viewer/provider`: the provider an app lists in `bootstrap/providers.ts` (the
 * installer adds it). It mounts the viewer at `/_strutvane/logs` on top of the framework's own
 * logging (ADR-0022): the files it shows are the ones `@strutvane/framework/log` writes.
 *
 * It connects to the app only through the framework's public seams (integration map: container
 * tokens and hooks), never through the framework's internals:
 * - **`LogManagerToken`** gives the log directory and the file channels writing into it (their
 *   names become the viewer's channel filter). Without a log manager the viewer reads `LOG_PATH`
 *   (default `storage/logs`).
 * - **`http.onRequest`** (handler `logViewer.serve`, after `auth.identity`): requests under the
 *   viewer path are answered by the viewer, with the actor `@strutvane/auth` resolved, so the app's
 *   gate can decide by user and role. Every other request passes through untouched.
 * - **`PermissionProviderToken`** (when bound) is handed to the gate, so {@link platformGate} can
 *   ask for `system.logs`.
 * - **`LoggerToken`**: every download and clear is written to the framework logger as an audit
 *   record, unless the app sets its own `onAudit`.
 *
 * **Access is closed by default** (see `viewer/access.ts`): open on loopback while
 * `APP_ENV=local`, otherwise only with `LOG_VIEWER_TOKEN` (RFC-0026: in the `APP_ENV`s that
 * `token.environments` lists, default `['local']`) or the gate the app grants, and the app's own
 * 404 for everyone else, so the viewer's existence isn't revealed. The gate is bound in the app's own
 * service provider; {@link platformGate} admits platform operators only (never a tenant's admin):
 *
 * ```ts
 * import { LogViewerGateToken, platformGate } from '@strutvane/log-viewer/provider'
 * app.container.value(LogViewerGateToken, { authorize: platformGate() })
 * ```
 *
 * Whatever the gate allows, an actor with a `tenantId` sees only its own tenant's records and can't
 * clear files (see `viewer/handler.ts`).
 *
 * Settings come from `config/log-viewer.ts` (key `logViewer` in `config/index.ts`; the installer
 * writes both): `enabled`, `path`, `token` (`{ environments }`; the value itself stays in `.env`)
 * and `ipAllowList`. Secrets are read through `app.env()` (process environment over `.env`),
 * never through the config tree, which `config:cache` writes to disk. Code-only rules (`authorize`,
 * `scopeRecords`, `onAudit`) come from the gate token or {@link createLogViewerProvider}'s options,
 * because a config file may be cached as JSON (`config:cache`), which can't hold functions.
 *
 * Failure scenarios:
 * - **No `config/log-viewer.ts`:** the defaults (enabled, `/_strutvane/logs`, the token from
 *   `LOG_VIEWER_TOKEN`).
 * - **An invalid setting** (a `path` with odd characters, a short token, a bad IP range): the boot
 *   fails naming the setting, because a typo must never silently open (or close) the viewer.
 * - **A gate that throws:** the request is refused with a reported 500 (fail closed).
 * - **Docker mode** (`STRUTVANE_IN_CONTAINER=1`): local mode can't open from the browser (the
 *   request comes from Docker's gateway address); the boot says where to sign in with the token.
 *
 * @module
 */
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type Logger,
} from '@strutvane/framework/contracts'
import {
  type Application,
  defineProvider,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
  type Token,
  token,
} from '@strutvane/framework/core'
import { type Env, LogManagerToken } from '@strutvane/framework/log'
import { readTokenConfig, type ToolTokenConfig } from './token/config.ts'
import { trustedProxyCount } from './viewer/access.ts'
import {
  createViewerHandler,
  type ViewerAuditEvent,
  type ViewerFailurePoint,
  type ViewerOptions,
} from './viewer/handler.ts'

export {
  LOG_VIEWER_PERMISSION,
  type PlatformGateOptions,
  platformGate,
} from './viewer/access.ts'

/** The viewer's access rules that only code can express (functions), plus the IP allow-list. */
export type ViewerAccessOptions = Pick<
  ViewerOptions,
  'authorize' | 'ipAllowList' | 'scopeRecords' | 'onAudit' | 'onError'
>

/**
 * The gate the app grants: bind it in your service provider to decide who may open the viewer.
 *
 * @example
 * app.container.value(LogViewerGateToken, { authorize: platformGate() })
 */
export const LogViewerGateToken: Token<ViewerAccessOptions> = token<ViewerAccessOptions>(
  'strutvane.log-viewer.gate',
)

/**
 * `config/log-viewer.ts`: the viewer's data-only settings.
 *
 * @example
 * export default defineConfig((env) => ({
 *   enabled: env.boolean('LOG_VIEWER_ENABLED', true),
 *   path: '/_strutvane/logs',
 *   token: env.optional('LOG_VIEWER_TOKEN'),
 * }))
 */
export interface LogViewerConfig {
  /** Serve the viewer at all. Default: `true` (still closed until access is granted). */
  readonly enabled?: boolean
  /** URL prefix. Default: `/_strutvane/logs`. */
  readonly path?: string
  /**
   * Where `LOG_VIEWER_TOKEN` applies: `{ environments: ['local'] }` (RFC-0026). Keep the value in
   * `.env`; `value` (or the 0.1 form, a plain string) is still read, at least 32 characters.
   */
  readonly token?: ToolTokenConfig
  /** Client IPs or CIDR ranges allowed to reach the viewer. Default: no IP restriction. */
  readonly ipAllowList?: readonly string[]
}

/** Options for {@link createLogViewerProvider}. */
export interface LogViewerProviderOptions {
  /** Access rules; each one set here overrides the same rule bound with {@link LogViewerGateToken}. */
  readonly viewer?: ViewerAccessOptions
  /**
   * Environment to read (`APP_ENV`, `APP_URL`, `LOG_PATH`, `LOG_VIEWER_TOKEN`, `TRUST_PROXY`).
   * Default: the app's own (`app.env()`: the process environment over `.env`).
   */
  readonly env?: Env
}

/** The variables the viewer reads, taken from the app so `.env` counts (D-10). */
const ENV_KEYS = ['APP_ENV', 'APP_URL', 'LOG_PATH', 'LOG_VIEWER_TOKEN', 'TRUST_PROXY'] as const

/** `STRUTVANE_IN_CONTAINER=1`: set by the generated `docker/compose.yaml`. */
const IN_CONTAINER_ENV = 'STRUTVANE_IN_CONTAINER'

/** The config key the installer registers `config/log-viewer.ts` under. */
export const CONFIG_KEY = 'logViewer'

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const HOOK_NAME = 'logViewer.serve'

/**
 * Create the log viewer provider (a factory, so every app and test gets fresh state).
 *
 * @example
 * // bootstrap/providers.ts
 * import { createLogViewerProvider } from '@strutvane/log-viewer/provider'
 * export default [AppServiceProvider, createLogViewerProvider({ viewer: { ipAllowList: ['10.0.0.0/8'] } })]
 */
export function createLogViewerProvider(options: LogViewerProviderOptions = {}): Provider {
  return defineProvider({
    name: '@strutvane/log-viewer',
    register() {
      // Nothing to bind: the gate token is the app's to bind, and an unbound one means "no gate".
    },
    boot(app) {
      const cfg = readConfig(app)
      if (cfg.enabled === false) return
      const env: Env = options.env ?? appEnvOf(app)
      const manager = app.container.has(LogManagerToken) ? app.make(LogManagerToken) : undefined
      const gate = app.container.has(LogViewerGateToken) ? app.make(LogViewerGateToken) : {}
      const access: ViewerAccessOptions = {
        ...pickAccess(cfg.ipAllowList === undefined ? {} : { ipAllowList: cfg.ipAllowList }),
        ...pickAccess(gate),
        ...pickAccess(options.viewer ?? {}),
      }
      const appEnv = manager?.config.env ?? env['APP_ENV']
      const files = manager === undefined ? undefined : fileChannels(manager.config)
      // Downloads and clears are always audited: the app's own hook, else the framework logger.
      const onAudit =
        access.onAudit ??
        (app.container.has(LoggerToken) ? auditToLogger(app.make(LoggerToken)) : undefined)
      // Internal failures (a throwing gate or hook, an unexpected error) are never silent.
      const onError =
        access.onError ??
        (app.container.has(LoggerToken) ? errorsToLogger(app.make(LoggerToken)) : undefined)
      const logger = app.container.has(LoggerToken)
        ? app.make(LoggerToken).child({ module: 'log-viewer' })
        : undefined
      const appUrl = readAppUrl(app, env)
      const tokenValue = cfg.token?.value
      if (tokenValue !== undefined && tokenValue !== '' && tokenValue !== env['LOG_VIEWER_TOKEN'])
        logger?.warn('log-viewer: the token is written in config/log-viewer.ts (token.value)', {
          hint: 'node strut config:cache writes the config tree to disk. Keep it in .env as LOG_VIEWER_TOKEN and use token: { environments: [...] }.',
        })
      const viewer = createViewerHandler({
        ...(files === undefined
          ? {}
          : { dir: files.dir, bases: files.bases, channels: files.channels }),
        ...(cfg.path === undefined ? {} : { basePath: cfg.path }),
        ...(tokenValue === undefined || tokenValue === '' ? {} : { token: tokenValue }),
        ...(cfg.token?.environments === undefined
          ? {}
          : { tokenEnvironments: cfg.token.environments }),
        ...(appUrl === undefined ? {} : { appUrl }),
        trustedProxies: trustedProxyCount(appConfig(app, 'app.trustProxy'), env['TRUST_PROXY']),
        env: appEnv === undefined ? env : { ...env, APP_ENV: appEnv },
        ...access,
        ...(onAudit === undefined ? {} : { onAudit }),
        ...(onError === undefined ? {} : { onError }),
        ...(logger === undefined
          ? {}
          : {
              onWarn: (message: string, fields?: Record<string, unknown>) =>
                logger.warn(message, fields),
            }),
      })
      if (logger !== undefined) explainDockerAccess(app, viewer, logger, appUrl, env)
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          if (!viewer.matches(p.request)) return undefined
          // Resolved per request, so a PermissionProvider bound late (or rebound in tests) is used.
          const permissions = app.container.has(PermissionProviderToken)
            ? app.make(PermissionProviderToken)
            : undefined
          const response = await viewer.serve(p.request, {
            actor: p.actor,
            ...(p.clientAddress === undefined ? {} : { ip: p.clientAddress }),
            ...(permissions === undefined ? {} : { permissions }),
          })
          // Refused: let the request through to the app, whose own 404 answers it (RFC-0026 §4),
          // so a refusal can't be told from a path the app doesn't have.
          if (response === undefined) return undefined
          control.stop()
          const answered: HttpRequestHookPayload = { ...p, response }
          return answered
        },
        { name: HOOK_NAME, after: ['auth.identity'] },
      )
    },
  })
}

/**
 * Read one variable the way the app does: `app.env()` on the framework's application (the process
 * environment over `.env`), the process environment on anything older. The provider is typed
 * against the core contract, which doesn't declare `env()`, so it is looked up, not assumed.
 */
function appEnvValue(app: Application, name: string): string | undefined {
  const read: unknown = Reflect.get(app, 'env')
  if (typeof read === 'function') {
    const value: unknown = Reflect.apply(read, app, [name])
    return typeof value === 'string' ? value : undefined
  }
  return process.env[name]
}

/** One resolved config value (`app.url`, `app.trustProxy`), or `undefined`. */
function appConfig(app: Application, key: string): unknown {
  const repository: unknown = Reflect.get(app, 'configRepository')
  if (typeof repository !== 'object' || repository === null) return undefined
  const has: unknown = Reflect.get(repository, 'has')
  const get: unknown = Reflect.get(repository, 'get')
  if (typeof has !== 'function' || typeof get !== 'function') return undefined
  return Reflect.apply(has, repository, [key]) === true
    ? Reflect.apply(get, repository, [key])
    : undefined
}

/** The viewer's variables, read through `app.env()` (the process environment over `.env`). */
function appEnvOf(app: Application): Env {
  const env: Record<string, string> = {}
  for (const key of ENV_KEYS) {
    const value = appEnvValue(app, key)
    if (value !== undefined) env[key] = value
  }
  return env
}

/** `APP_URL` (config `app.url` first): its host may show the sign-in form. */
function readAppUrl(app: Application, env: Env): string | undefined {
  const configured: unknown = appConfig(app, 'app.url') ?? env['APP_URL']
  return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : undefined
}

/**
 * In Docker mode (the generated `docker/compose.yaml` sets `STRUTVANE_IN_CONTAINER=1`), say once
 * at boot how to get in, so the 404 isn't a mystery (RFC-0026 §7). Local mode stays closed there
 * on purpose: a published port reaches the app from Docker's gateway address, which can't tell the
 * developer's browser from any other client once the port is published beyond 127.0.0.1. Never
 * prints the token.
 */
function explainDockerAccess(
  app: Application,
  viewer: { readonly basePath: string; readonly tokenAccess: boolean },
  logger: Logger,
  appUrl: string | undefined,
  env: Env,
): void {
  if ((env['APP_ENV'] ?? '').trim().toLowerCase() !== 'local') return
  if (appEnvValue(app, IN_CONTAINER_ENV)?.trim() !== '1') return
  if (app.container.has(LogViewerGateToken)) return
  if (viewer.tokenAccess) {
    const origin =
      appUrl !== undefined && URL.canParse(appUrl)
        ? new URL(appUrl).origin
        : 'http://localhost:<port>'
    logger.info(
      `log-viewer: open ${origin}${viewer.basePath}/login and paste LOG_VIEWER_TOKEN from .env`,
      {
        hint: 'Scripts send it as "Authorization: Bearer <token>". node strut log-viewer:token makes a new one.',
      },
    )
    return
  }
  logger.warn(
    'log-viewer: local mode does not open from your browser while the app runs in Docker',
    {
      hint: `Docker delivers requests to a published port from its gateway address, not loopback. Set LOG_VIEWER_TOKEN (node strut log-viewer:token writes one to .env) and sign in at ${viewer.basePath}/login, or bind a gate: app.container.value(LogViewerGateToken, { authorize: platformGate() }).`,
    },
  )
}

/** What the provider needs from the resolved `config/logging`. */
interface LoggingFacts {
  readonly path: string
  readonly channels: Readonly<
    Record<string, { readonly driver: string; readonly dir?: string; readonly base?: string }>
  >
}

/** The file channels writing into the default log directory, as the viewer's bases and channels. */
export function fileChannels(config: LoggingFacts): {
  readonly dir: string
  readonly bases: readonly string[]
  readonly channels: Readonly<Record<string, string>>
} {
  const channels: Record<string, string> = {}
  for (const [name, channel] of Object.entries(config.channels)) {
    if (
      (channel.driver === 'single' || channel.driver === 'daily') &&
      channel.dir === config.path &&
      channel.base !== undefined
    )
      channels[name] = channel.base
  }
  const bases = [...new Set(Object.values(channels))]
  return bases.length > 0
    ? { dir: config.path, bases, channels }
    : { dir: config.path, bases: ['strutvane'], channels: {} }
}

/**
 * Read and check `config('logViewer')`. Absent is fine (the defaults); a value of the wrong type is
 * a boot error naming the setting.
 *
 * @example
 * readConfig({ settings: { logViewer: { enabled: false } } }) // { enabled: false }
 */
export function readConfig(app: Pick<Application, 'settings'>): LogViewerConfig {
  const value: unknown = Reflect.get(app.settings, CONFIG_KEY)
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(
      'config/log-viewer.ts must export an object of settings (enabled, path, token, ipAllowList)',
    )
  const read = (key: string): unknown => Reflect.get(value, key)
  const enabled = read('enabled')
  const path = read('path')
  const tokenValue = read('token')
  const ipAllowList = read('ipAllowList')
  if (enabled !== undefined && typeof enabled !== 'boolean')
    throw new TypeError('config/log-viewer.ts: enabled must be true or false')
  if (path !== undefined && typeof path !== 'string')
    throw new TypeError('config/log-viewer.ts: path must be a URL path like /_strutvane/logs')
  const tokenConfig = readTokenConfig(tokenValue, (setting, expected) => {
    throw new TypeError(`config/log-viewer.ts: ${setting} must be ${expected}`)
  })
  if (
    ipAllowList !== undefined &&
    (!Array.isArray(ipAllowList) || ipAllowList.some((entry) => typeof entry !== 'string'))
  )
    throw new TypeError('config/log-viewer.ts: ipAllowList must be a list of IPs or CIDR ranges')
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(path === undefined ? {} : { path }),
    ...(tokenConfig.value === undefined && tokenConfig.environments === undefined
      ? {}
      : { token: tokenConfig }),
    ...(ipAllowList === undefined ? {} : { ipAllowList: ipAllowList as readonly string[] }),
  }
}

/**
 * The default audit hook: one record per download or clear, written through the framework logger
 * (so it lands in the app's log channels and is redacted like everything else). A clear (files
 * were deleted) is logged at `warn`, a download at `info`.
 *
 * @example
 * createViewerHandler({ onAudit: auditToLogger(app.make(LoggerToken)) })
 */
export function auditToLogger(logger: Logger): (event: ViewerAuditEvent) => void {
  const log = logger.child({ module: 'log-viewer', audit: true })
  return (event) => {
    const fields = { ...event }
    if (event.action === 'clear') log.warn('log viewer: files cleared', fields)
    else log.info('log viewer: logs downloaded', fields)
  }
}

/**
 * Write the viewer's internal failures to the framework logger (redaction applies there), so a
 * broken gate or hook shows up in the logs instead of as an unexplained refusal.
 *
 * @example
 * createViewerHandler({ onError: errorsToLogger(app.make(LoggerToken)) })
 */
export function errorsToLogger(
  logger: Logger,
): (error: unknown, where: ViewerFailurePoint) => void {
  const log = logger.child({ module: 'log-viewer' })
  return (error, where) => {
    log.error('log viewer: internal failure, the request was refused', {
      where,
      error: error instanceof Error ? error : String(error),
    })
  }
}

/**
 * Keep only the access keys that are actually set. An empty `ipAllowList` counts as not set: it
 * means "no IP restriction", so it must never replace a real list set elsewhere (config, gate or
 * provider options) and silently lift that restriction.
 */
function pickAccess(source: ViewerAccessOptions): ViewerAccessOptions {
  return {
    ...(source.authorize ? { authorize: source.authorize } : {}),
    ...(source.ipAllowList !== undefined && source.ipAllowList.length > 0
      ? { ipAllowList: source.ipAllowList }
      : {}),
    ...(source.scopeRecords ? { scopeRecords: source.scopeRecords } : {}),
    ...(source.onAudit ? { onAudit: source.onAudit } : {}),
    ...(source.onError ? { onError: source.onError } : {}),
  }
}

/** The log viewer provider for `bootstrap/providers.ts`. */
const provider: Provider = createLogViewerProvider()
export default provider
