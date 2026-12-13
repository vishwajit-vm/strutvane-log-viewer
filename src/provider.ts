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
 * `APP_ENV=local`, otherwise only with `LOG_VIEWER_TOKEN` or the gate the app grants, and a 404 for
 * everyone else, so the viewer's existence isn't revealed. The gate is bound in the app's own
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
 * writes both): `enabled`, `path`, `token` and `ipAllowList`. Code-only rules (`authorize`,
 * `scopeRecords`, `onAudit`) come from the gate token or {@link createLogViewerProvider}'s options,
 * because a config file may be cached as JSON (`config:cache`), which can't hold functions.
 *
 * Failure scenarios:
 * - **No `config/log-viewer.ts`:** the defaults (enabled, `/_strutvane/logs`, the token from
 *   `LOG_VIEWER_TOKEN`).
 * - **An invalid setting** (a `path` with odd characters, a short token, a bad IP range): the boot
 *   fails naming the setting, because a typo must never silently open (or close) the viewer.
 * - **A gate that throws:** the request gets a 404 (fail closed).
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
  /** Viewer token (at least 16 characters). Default: `LOG_VIEWER_TOKEN`. */
  readonly token?: string
  /** Client IPs or CIDR ranges allowed to reach the viewer. Default: no IP restriction. */
  readonly ipAllowList?: readonly string[]
}

/** Options for {@link createLogViewerProvider}. */
export interface LogViewerProviderOptions {
  /** Access rules; each one set here overrides the same rule bound with {@link LogViewerGateToken}. */
  readonly viewer?: ViewerAccessOptions
  /** Environment to read (`APP_ENV`, `LOG_PATH`, `LOG_VIEWER_TOKEN`). Default: `process.env`. */
  readonly env?: Env
}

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
      const env = options.env ?? process.env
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
      const viewer = createViewerHandler({
        ...(files === undefined
          ? {}
          : { dir: files.dir, bases: files.bases, channels: files.channels }),
        ...(cfg.path === undefined ? {} : { basePath: cfg.path }),
        ...(cfg.token === undefined || cfg.token === '' ? {} : { token: cfg.token }),
        env: appEnv === undefined ? env : { ...env, APP_ENV: appEnv },
        ...access,
        ...(onAudit === undefined ? {} : { onAudit }),
        ...(onError === undefined ? {} : { onError }),
      })
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          if (!viewer.matches(p.request)) return undefined
          control.stop()
          // Resolved per request, so a PermissionProvider bound late (or rebound in tests) is used.
          const permissions = app.container.has(PermissionProviderToken)
            ? app.make(PermissionProviderToken)
            : undefined
          const answered: HttpRequestHookPayload = {
            ...p,
            response: await viewer.fetch(p.request, {
              actor: p.actor,
              ...(p.clientAddress === undefined ? {} : { ip: p.clientAddress }),
              ...(permissions === undefined ? {} : { permissions }),
            }),
          }
          return answered
        },
        { name: HOOK_NAME, after: ['auth.identity'] },
      )
    },
  })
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
  if (tokenValue !== undefined && tokenValue !== null && typeof tokenValue !== 'string')
    throw new TypeError('config/log-viewer.ts: token must be a string (LOG_VIEWER_TOKEN)')
  if (
    ipAllowList !== undefined &&
    (!Array.isArray(ipAllowList) || ipAllowList.some((entry) => typeof entry !== 'string'))
  )
    throw new TypeError('config/log-viewer.ts: ipAllowList must be a list of IPs or CIDR ranges')
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(path === undefined ? {} : { path }),
    ...(typeof tokenValue === 'string' ? { token: tokenValue } : {}),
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
