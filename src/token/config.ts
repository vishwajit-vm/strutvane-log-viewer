/**
 * The `token` setting of a developer tool's config file (RFC-0026 §1 and §4 step 3):
 *
 * ```ts
 * token: {
 *   // Where a valid token opens the tool. Default ['local'].
 *   environments: ['local'],
 * },
 * ```
 *
 * The secret itself comes from `.env` (`INSPECTOR_TOKEN`, `LOG_VIEWER_TOKEN`) through
 * `app.env()`, never through the config tree: `node strut config:cache` writes the config tree to
 * disk, and a secret must not end up there. A config file may still set `value` explicitly (or,
 * for the log viewer's 0.1 files, give `token` as a plain string); a value equal to the `.env` one
 * counts as coming from `.env`.
 *
 * Local copy until the framework ships the shared helper (RFC-0026 §8).
 *
 * @module
 */

/** The shortest token accepted: 32 characters (RFC-0026 §1). The default is 43 (32 bytes). */
export const MIN_TOKEN_LENGTH = 32

/** The environments token access works in when the app lists none. */
export const DEFAULT_TOKEN_ENVIRONMENTS: readonly string[] = Object.freeze(['local'])

/** An `APP_ENV` name in `token.environments`. */
const ENVIRONMENT = /^[a-z][a-z0-9_-]{0,31}$/

/**
 * The `token` setting as written.
 *
 * @example
 * const token: ToolTokenConfig = { value: undefined, environments: ['local', 'staging'] }
 */
export interface ToolTokenConfig {
  /** A value set in the config file itself (`undefined`: read the `.env` key). */
  readonly value: string | undefined
  /** The environments listed, lowercase; `undefined` when the app listed none (the default applies). */
  readonly environments: readonly string[] | undefined
}

/**
 * Validate the raw `token` setting. `fail` throws the package's own config error.
 *
 * @example
 * readTokenConfig({ environments: ['local', 'staging'] }, fail).environments // ['local', 'staging']
 */
export function readTokenConfig(
  raw: unknown,
  fail: (setting: string, expected: string) => never,
): ToolTokenConfig {
  if (raw === undefined || raw === null) return { value: undefined, environments: undefined }
  if (typeof raw === 'string') return { value: raw, environments: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw))
    fail('token', 'an object such as { environments: ["local"] }')
  const input = raw as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'value' && key !== 'environments')
      fail(`token.${key}`, 'one of value, environments')
  }
  const value = input['value']
  if (value !== undefined && value !== null && typeof value !== 'string')
    fail('token.value', 'a string (leave it out to read the .env key)')
  const list = input['environments']
  let environments: readonly string[] | undefined
  if (list !== undefined) {
    if (!Array.isArray(list) || list.length === 0 || list.length > 20)
      fail('token.environments', 'a list of 1 to 20 APP_ENV names, such as ["local"]')
    const names = list.map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : ''))
    if (names.some((name) => !ENVIRONMENT.test(name)))
      fail('token.environments', 'a list of APP_ENV names (letters, digits, _ and -)')
    environments = Object.freeze([...new Set(names)])
  }
  return { value: typeof value === 'string' ? value : undefined, environments }
}

/**
 * Where a configured token came from and whether it is long enough.
 *
 * @example
 * const resolved: ResolvedToken = { token: undefined, state: 'empty', source: 'env' }
 */
export interface ResolvedToken {
  /** The token, when one is set (whatever its length; the caller applies its length policy). */
  readonly token: string | undefined
  /** `empty`: none set; `too_short`: under {@link MIN_TOKEN_LENGTH}; `ok`. */
  readonly state: 'empty' | 'too_short' | 'ok'
  /** `config`: written in the config file; `env`: from the `.env` key. */
  readonly source: 'config' | 'env'
}

/**
 * Pick the token: the config file's own value when it sets one, else the `.env` value.
 *
 * @example
 * resolveToken(undefined, app.env('INSPECTOR_TOKEN')).state // 'ok' | 'empty' | 'too_short'
 */
export function resolveToken(
  configured: string | undefined,
  envValue: string | undefined,
): ResolvedToken {
  const fromEnv = envValue?.trim() ?? ''
  const fromConfig = configured?.trim() ?? ''
  const token = fromConfig !== '' ? fromConfig : fromEnv
  const source = fromConfig !== '' && fromConfig !== fromEnv ? 'config' : 'env'
  if (token === '') return { token: undefined, state: 'empty', source }
  return { token, state: token.length < MIN_TOKEN_LENGTH ? 'too_short' : 'ok', source }
}

/**
 * Does token access apply in `appEnv` (`APP_ENV`)?
 *
 * @example
 * tokenEnvironmentAllows(['local'], 'Local') // true
 * tokenEnvironmentAllows(['local'], 'production') // false
 */
export function tokenEnvironmentAllows(environments: readonly string[], appEnv: string): boolean {
  return environments.includes(appEnv.trim().toLowerCase())
}
