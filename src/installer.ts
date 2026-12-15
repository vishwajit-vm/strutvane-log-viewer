/**
 * `@strutvane/log-viewer/installer`: what `node strut add log-viewer` runs (declared as
 * `strutvane.installer` in package.json, blueprint §3.3). It installs the viewer completely, in one
 * transaction the framework's devkit previews (`--dry-run --diff`) and commits or rolls back:
 *
 * 1. `config/log-viewer.ts`: the viewer's settings (kept if it already exists: it is the app's).
 * 2. `config/index.ts`: lists it under the `logViewer` key, so `config('logViewer')` loads it.
 * 3. `.env` / `.env.example`: `LOG_VIEWER_ENABLED`, and `LOG_VIEWER_TOKEN` (RFC-0026): 32 random
 *    bytes the framework's devkit generates into `.env` only (`.env.example` gets the key with an
 *    empty value). An existing value, even an empty one, is never replaced
 *    (`node strut log-viewer:token` does that), and the value is never printed.
 * 4. `bootstrap/providers.ts`: registers `@strutvane/log-viewer/provider` (an older app with a
 *    `strutvane.config.ts` gets it through the framework's config patcher instead).
 *
 * Nothing here hard-codes another package, install order never changes the result, and running it
 * twice changes nothing the second time. A file that doesn't look like the skeleton's is never
 * guessed at: the installer prints the one line to add by hand instead. `uninstall` reverses steps
 * 2–4 and keeps `config/log-viewer.ts` (it may hold the developer's edits).
 *
 * @module
 */
import {
  type DevkitInstallContext,
  type DevkitInstaller,
  defineInstaller,
} from '@strutvane/framework/devkit'
import {
  addConfigKey,
  addProvider,
  CONFIG_LOCAL,
  CONFIG_SPECIFIER,
  PROVIDER_LOCAL,
  PROVIDER_SPECIFIER,
  removeConfigKey,
  removeProvider,
} from './install/patch.ts'

/** Where the installer writes and edits files, relative to the project root. */
export const INSTALL_PATHS = {
  config: 'config/log-viewer.ts',
  configIndex: 'config/index.ts',
  providers: 'bootstrap/providers.ts',
  legacyConfig: 'strutvane.config.ts',
} as const

/** The generated compose file of a Docker-mode app (create-strutvane `--docker`). */
const COMPOSE_FILE = 'docker/compose.yaml'

/** The `.env` comment above `LOG_VIEWER_TOKEN`. */
export const TOKEN_ENV_COMMENT =
  'Opens the log viewer at /_strutvane/logs/login or as "Authorization: Bearer <token>" (APP_ENVs in token.environments). Rotate: node strut log-viewer:token'

/** The `.env` section the installer writes into. */
export const TOKEN_ENV_SECTION = 'Log viewer (@strutvane/log-viewer)'

/** The `.env` keys the installer adds. */
export const ENV_KEYS: readonly string[] = ['LOG_VIEWER_ENABLED', 'LOG_VIEWER_TOKEN']

/** The `config/log-viewer.ts` the installer writes. */
export const CONFIG_TEMPLATE = `// The log viewer (@strutvane/log-viewer): browse, search, tail and export the app's logs.
// Open it at /_strutvane/logs while \`node strut dev\` runs.
//
// It is closed by default. It opens on localhost while APP_ENV=local, with LOG_VIEWER_TOKEN from
// .env (Docker too: sign in at /_strutvane/logs/login, or send "Authorization: Bearer <token>")
// in the APP_ENVs listed under token.environments, or for the users your gate allows. A bound
// gate is then the only rule. node strut log-viewer:token writes a new token. Bind the gate in
// app/providers/app.provider.ts:
//
//   import { LogViewerGateToken, platformGate } from '@strutvane/log-viewer/provider'
//   app.container.value(LogViewerGateToken, { authorize: platformGate() })
//
// platformGate() admits platform users (no tenant) with the 'system.logs' permission (or, without
// a permission provider, the platform 'admin' role). The log files hold every tenant's records, so
// a tenant's own admin is never let in by it; any user with a tenant who does get in sees only
// that tenant's records and can't clear files.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  /** Serve the viewer at all (it still stays closed until access is granted). */
  enabled: env.boolean('LOG_VIEWER_ENABLED', true),
  /** Where it lives. Letters, digits, /, _ and - only. */
  path: '/_strutvane/logs',
  /**
   * LOG_VIEWER_TOKEN (read from .env, never written here) opens the viewer only in these
   * APP_ENVs. Add 'staging' only for a staging app without sign-in; never add 'production' lightly.
   */
  token: { environments: ['local'] },
  /**
   * Only these client IPs or CIDR ranges may reach it, e.g. ['10.0.0.0/8']: the app's client
   * address (the socket peer, or with TRUST_PROXY set the address your trusted proxies report).
   * Empty: no IP restriction; the rules above still decide who gets in.
   */
  ipAllowList: [] as string[],
}))
`

/** Read a project file, or `undefined` when it doesn't exist. */
async function readIfExists(ctx: DevkitInstallContext, path: string): Promise<string | undefined> {
  return (await ctx.fs.exists(path)) ? ctx.fs.read(path) : undefined
}

/** Step 2: list the config file in `config/index.ts`. */
async function registerConfig(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.configIndex)
  if (source === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} was not found, so the viewer uses its defaults. To use ${INSTALL_PATHS.config}, import it as ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}' and add ${CONFIG_LOCAL} to your config files.`,
    )
    return
  }
  const edited = addConfigKey(source)
  if (edited === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} has an unexpected shape, so it was not changed. Add these two lines yourself: import ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}', and ${CONFIG_LOCAL} in the exported object.`,
    )
    return
  }
  if (edited !== source) await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
}

/** Step 4: register the provider. */
async function registerProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = addProvider(source)
    if (edited === undefined) {
      ctx.log.warn(
        `${INSTALL_PATHS.providers} has an unexpected shape, so it was not changed. Add the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}', and ${PROVIDER_LOCAL} in the providers array.`,
      )
      return
    }
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig)) {
    await ctx.config.registerProvider(PROVIDER_SPECIFIER)
    return
  }
  ctx.log.warn(
    `Neither ${INSTALL_PATHS.providers} nor ${INSTALL_PATHS.legacyConfig} was found. Register the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}' and add it to your providers.`,
  )
}

/** Undo step 4. */
async function unregisterProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = removeProvider(source)
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig))
    await ctx.config.unregisterProvider(PROVIDER_SPECIFIER)
}

/**
 * The installer, loaded by `node strut add log-viewer` / `node strut remove log-viewer`.
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/blog', dryRun: true })
 */
export const installer: DevkitInstaller = defineInstaller({
  name: 'log-viewer',
  description: 'The log viewer at /_strutvane/logs: browse, search, tail and export the app logs.',
  async install(ctx: DevkitInstallContext): Promise<void> {
    if (!(await ctx.fs.exists(INSTALL_PATHS.config)))
      await ctx.fs.write(INSTALL_PATHS.config, CONFIG_TEMPLATE)
    await registerConfig(ctx)
    await ctx.env.add(TOKEN_ENV_SECTION, [
      {
        key: 'LOG_VIEWER_ENABLED',
        value: 'true',
        comment:
          'Serve the log viewer at /_strutvane/logs (it stays closed until access is granted).',
      },
      // Generated by the devkit (32 random bytes) into .env only; never printed.
      { key: 'LOG_VIEWER_TOKEN', secret: true, comment: TOKEN_ENV_COMMENT },
    ])
    await registerProvider(ctx)
    ctx.log.info(
      'The log viewer is at /_strutvane/logs. It opens on localhost while APP_ENV=local. A token was written to .env as LOG_VIEWER_TOKEN (an existing value, even an empty one, is kept: node strut log-viewer:token writes a new one): open /_strutvane/logs/login and paste it, or send it as "Authorization: Bearer <token>" (APP_ENV=local only, unless token.environments in config/log-viewer.ts lists more). Bind LogViewerGateToken to choose who else may open it.',
    )
    if (await ctx.fs.exists(COMPOSE_FILE))
      ctx.log.info(
        `This app runs in Docker (${COMPOSE_FILE}): local mode does not open from your browser there (Docker delivers published-port requests from its gateway address, not loopback). Use LOG_VIEWER_TOKEN at /_strutvane/logs/login, or bind a gate and sign in.`,
      )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await unregisterProvider(ctx)
    const index = await readIfExists(ctx, INSTALL_PATHS.configIndex)
    if (index !== undefined) {
      const edited = removeConfigKey(index)
      if (edited !== index)
        await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
    }
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(`${INSTALL_PATHS.config} was kept: delete it if you no longer need it.`)
  },
})

export default installer
