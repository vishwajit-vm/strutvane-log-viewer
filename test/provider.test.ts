// The provider on the framework's real kernel pieces: the core app, the container, the hooks and
// the framework's own log manager (LogManagerToken), driven the way the HTTP kernel drives
// `http.onRequest` (an identity handler named `auth.identity` stands in for @strutvane/auth).
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Env as ConfigEnv } from '@strutvane/framework'
import type { Actor, HttpRequestHookPayload, Logger } from '@strutvane/framework/contracts'
import {
  createApp,
  defineProvider,
  HooksToken,
  LoggerToken,
  type Provider,
} from '@strutvane/framework/core'
import { createLogManager, LogManagerToken } from '@strutvane/framework/log'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { CONFIG_TEMPLATE } from '../src/installer.ts'
import provider, {
  createLogViewerProvider,
  errorsToLogger,
  fileChannels,
  HOOK_NAME,
  LogViewerGateToken,
  type LogViewerProviderOptions,
  platformGate,
  readConfig,
  type ViewerAccessOptions,
} from '../src/provider.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0))
    await rm(d, { recursive: true, force: true, maxRetries: 10 }).catch(() => undefined)
})

const ADMIN: Actor = { id: 'u1', type: 'user', roles: ['admin'], attrs: {} }
const MEMBER: Actor = { id: 'u2', type: 'user', roles: ['member'], attrs: {} }

interface BootOptions {
  readonly appEnv: string
  readonly logViewer?: unknown
  readonly gate?: ViewerAccessOptions
  readonly options?: LogViewerProviderOptions
  /** Bind the framework's log manager (as the Application does). Default: true. */
  readonly manager?: boolean
  /** The actor the stand-in identity provider resolves. */
  readonly actor?: Actor | null
  /** Bind this as the framework logger. */
  readonly logger?: Logger
}

async function boot(o: BootOptions) {
  const root = await mkdtemp(join(tmpdir(), 'sv-log-viewer-'))
  dirs.push(root)
  const logs = join(root, 'storage', 'logs')
  await mkdir(logs, { recursive: true })
  const env = { APP_ENV: o.appEnv, LOG_FORMAT: 'json' }
  // The app's own pieces, registered before the viewer like an app's providers would be.
  const appProvider: Provider = defineProvider({
    name: 'app',
    register(app) {
      if (o.manager !== false)
        app.container.value(
          LogManagerToken,
          createLogManager({
            root,
            env,
            config: { channels: { payments: { driver: 'daily', name: 'payments' } } },
          }),
        )
      if (o.gate) app.container.value(LogViewerGateToken, o.gate)
      if (o.logger) app.container.value(LoggerToken, o.logger)
    },
  })
  const viewerProvider = createLogViewerProvider({ env, ...o.options })
  // Registered after the viewer, so only the `after` hint can put the identity first.
  const identity: Provider = defineProvider({
    name: 'identity',
    register() {},
    boot(app) {
      app
        .make(HooksToken)
        .on(
          'http.onRequest',
          (payload) => ({ ...(payload as HttpRequestHookPayload), actor: o.actor ?? null }),
          { name: 'auth.identity' },
        )
    },
  })
  const app = createApp({
    config: o.logViewer === undefined ? {} : { logViewer: o.logViewer },
    providers: [appProvider, viewerProvider, identity],
  })
  await app.boot()
  const hooks = app.make(HooksToken)
  /**
   * Drive `http.onRequest` like the HTTP kernel: a `Host` header from the URL (as every browser
   * sends), the loopback peer for `http://localhost` URLs unless the test names one, and when no
   * hook answers, the app's own 404 (marked `x-from: app`), as the router gives for a path it
   * doesn't have.
   */
  const request = async (
    url: string,
    init: {
      clientAddress?: string
      headers?: Record<string, string>
      method?: string
      body?: string
    } = {},
  ): Promise<Response> => {
    const parsed = new URL(url)
    const clientAddress =
      'clientAddress' in init
        ? init.clientAddress
        : parsed.hostname === 'localhost'
          ? '127.0.0.1'
          : undefined
    const payload: HttpRequestHookPayload = {
      request: new Request(url, {
        headers: { host: parsed.host, ...init.headers },
        ...(init.method === undefined ? {} : { method: init.method }),
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
      actor: null,
      tenant: undefined,
      ...(clientAddress === undefined ? {} : { clientAddress }),
    }
    const out = (await hooks.run('http.onRequest', payload)) as HttpRequestHookPayload
    return out.response ?? APP_404()
  }
  return { app, logs, request }
}

/** The app's own 404 (what the router answers when no hook did). */
const APP_404 = (): Response =>
  new Response('Not Found', { status: 404, headers: { 'x-from': 'app' } })

/** Did the request pass through to the app (no hook answered)? */
const passedThrough = (response: Response): boolean => response.headers.get('x-from') === 'app'

const LOCAL = 'http://localhost:3000/_strutvane/logs'
const PROD = 'https://app.example.test/_strutvane/logs'

describe('@strutvane/log-viewer/provider', () => {
  test('exports a ready provider', () => {
    expect(provider.name).toBe('@strutvane/log-viewer')
    expect(HOOK_NAME).toBe('logViewer.serve')
  })

  test('local: the page opens on loopback; production: a 404; other paths pass through', async () => {
    const local = await boot({ appEnv: 'local' })
    expect((await local.request(LOCAL))?.status).toBe(200)
    expect(passedThrough(await local.request('http://localhost:3000/api/posts'))).toBe(true)
    await local.app.shutdown()
    const prod = await boot({ appEnv: 'production' })
    expect((await prod.request(PROD))?.status).toBe(404)
    expect((await prod.request(`${PROD}/api/records`))?.status).toBe(404)
    await prod.app.shutdown()
  })

  test('APP_ENV comes from the log manager, not only from process.env', async () => {
    // The manager was built with APP_ENV=production, the provider env says local: production wins.
    const { app, request } = await boot({
      appEnv: 'production',
      options: { env: { APP_ENV: 'local' } },
    })
    expect((await request(LOCAL))?.status).toBe(404)
    await app.shutdown()
  })

  test('the gate the app binds decides by actor; a throwing gate fails closed', async () => {
    const authorize: ViewerAccessOptions['authorize'] = (_request, { actor }) =>
      actor?.roles.includes('admin') === true
    const admin = await boot({ appEnv: 'production', gate: { authorize }, actor: ADMIN })
    expect((await admin.request(`${PROD}/api/files`))?.status).toBe(200)
    await admin.app.shutdown()
    const member = await boot({ appEnv: 'production', gate: { authorize }, actor: MEMBER })
    expect((await member.request(`${PROD}/api/files`))?.status).toBe(404)
    await member.app.shutdown()
    const nobody = await boot({ appEnv: 'production', gate: { authorize } })
    expect((await nobody.request(`${PROD}/api/files`))?.status).toBe(404)
    await nobody.app.shutdown()
    const broken = await boot({
      appEnv: 'production',
      gate: {
        authorize: () => {
          throw new Error('gate bug')
        },
      },
      actor: ADMIN,
    })
    // Refused (fail closed), but as a reported 500, never a silent 404.
    expect((await broken.request(`${PROD}/api/files`))?.status).toBe(500)
    await broken.app.shutdown()
  })

  test('internal failures reach the onError the app sets, else the framework logger', async () => {
    const where: string[] = []
    const custom = await boot({
      appEnv: 'production',
      gate: {
        authorize: () => {
          throw new Error('gate bug')
        },
      },
      options: { viewer: { onError: (_error, point) => where.push(point) } },
    })
    expect((await custom.request(`${PROD}/api/files`))?.status).toBe(500)
    expect(where).toEqual(['authorize'])
    await custom.app.shutdown()

    const lines: [string, unknown][] = []
    const logger: Logger = {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (msg, fields) => lines.push([msg, fields]),
      fatal: () => undefined,
      child: () => logger,
      isLevelEnabled: () => true,
      flush: async () => undefined,
    }
    errorsToLogger(logger)(new Error('boom'), 'scope')
    errorsToLogger(logger)('not an error', 'request')
    expect(lines[0]?.[0]).toContain('log viewer: internal failure')
    expect(lines[0]?.[1]).toMatchObject({ where: 'scope' })
    expect(lines[1]?.[1]).toEqual({ where: 'request', error: 'not an error' })
  })

  test('RFC-0026: Docker boot says where to sign in; nothing the logger gets carries the token', async () => {
    const lines: string[] = []
    const record =
      (level: string) =>
      (message: string, fields?: unknown): void => {
        lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`)
      }
    const logger: Logger = {
      trace: record('trace'),
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      fatal: record('fatal'),
      child: () => logger,
      isLevelEnabled: () => true,
      flush: async () => undefined,
    }
    const token = randomBytes(32).toString('base64url')
    vi.stubEnv('STRUTVANE_IN_CONTAINER', '1')
    try {
      const { app, request } = await boot({
        appEnv: 'local',
        logger,
        options: {
          env: { APP_ENV: 'local', APP_URL: 'http://localhost:3000', LOG_VIEWER_TOKEN: token },
        },
      })
      expect(lines.join('\n')).toContain(
        'log-viewer: open http://localhost:3000/_strutvane/logs/login and paste LOG_VIEWER_TOKEN from .env',
      )
      const docker = { clientAddress: '172.17.0.1' }
      const url = 'http://0.0.0.0:3000/_strutvane/logs/api/files'
      await request(url, {
        ...docker,
        headers: { host: 'localhost:3000', authorization: `Bearer ${token}` },
      })
      await request(`${url}?token=${token}`, { ...docker, headers: { host: 'localhost:3000' } })
      await request(url, {
        ...docker,
        headers: { host: 'localhost:3000', authorization: `Bearer ${token}x` },
      })
      await app.shutdown()
      const short = await boot({
        appEnv: 'local',
        logger,
        options: { env: { APP_ENV: 'local', LOG_VIEWER_TOKEN: token.slice(0, 20) } },
      })
      expect(lines.join('\n')).toContain('shorter than 32 characters')
      await short.app.shutdown()
      const none = await boot({ appEnv: 'local', logger, options: { env: { APP_ENV: 'local' } } })
      expect(lines.join('\n')).toContain('node strut log-viewer:token')
      await none.app.shutdown()
    } finally {
      vi.unstubAllEnvs()
    }
    expect(lines.join('\n')).not.toContain(token.slice(0, 16))
  })

  test('provider options override the bound gate', async () => {
    const { app, request } = await boot({
      appEnv: 'production',
      gate: { authorize: () => true },
      options: { viewer: { authorize: () => false } },
    })
    expect((await request(`${PROD}/api/files`))?.status).toBe(404)
    await app.shutdown()
  })

  test('ipAllowList from config uses the hook clientAddress and fails closed without it', async () => {
    const { app, request } = await boot({
      appEnv: 'production',
      logViewer: { ipAllowList: ['10.0.0.0/8'] },
      gate: { authorize: () => true },
    })
    expect((await request(`${PROD}/api/files`, { clientAddress: '10.1.2.3' }))?.status).toBe(200)
    expect((await request(`${PROD}/api/files`, { clientAddress: '192.168.1.5' }))?.status).toBe(404)
    expect((await request(`${PROD}/api/files`))?.status).toBe(404)
    await app.shutdown()
  })

  test('an empty ipAllowList never replaces a real one set elsewhere (it would lift it)', async () => {
    const fromConfig = await boot({
      appEnv: 'production',
      logViewer: { ipAllowList: ['10.0.0.0/8'] },
      gate: { authorize: () => true, ipAllowList: [] },
      options: { viewer: { ipAllowList: [] } },
    })
    expect(
      (await fromConfig.request(`${PROD}/api/files`, { clientAddress: '10.1.2.3' }))?.status,
    ).toBe(200)
    expect(
      (await fromConfig.request(`${PROD}/api/files`, { clientAddress: '192.168.1.5' }))?.status,
    ).toBe(404)
    await fromConfig.app.shutdown()
  })

  test('local mode checks the peer address and the Host header', async () => {
    const { app, request } = await boot({ appEnv: 'local' })
    const url = `${LOCAL}/api/files`
    expect((await request(url, { clientAddress: '127.0.0.1' }))?.status).toBe(200)
    expect((await request(url, { clientAddress: '192.168.1.20' }))?.status).toBe(404)
    expect((await request(url, { headers: { host: 'evil.test' } }))?.status).toBe(404)
    await app.shutdown()
  })

  test('0.1 config (token as a string): honoured in staging (grace), never in production without environments', async () => {
    const token = 'a-long-enough-viewer-token-0123456789' // trufflehog:ignore
    const bearer = (value: string) => ({ headers: { authorization: `Bearer ${value}` } })
    const staging = await boot({ appEnv: 'staging', logViewer: { token } })
    expect((await staging.request(`${PROD}/api/files`, bearer(token)))?.status).toBe(200)
    const wrong = await staging.request(`${PROD}/api/files`, bearer('wrong-token-123456')) // trufflehog:ignore
    expect(passedThrough(wrong)).toBe(true)
    await staging.app.shutdown()
    const prod = await boot({ appEnv: 'production', logViewer: { token } })
    expect(passedThrough(await prod.request(`${PROD}/api/files`, bearer(token)))).toBe(true)
    await prod.app.shutdown()
    const listed = await boot({
      appEnv: 'production',
      logViewer: { token: { value: token, environments: ['production'] } },
    })
    expect((await listed.request(`${PROD}/api/files`, bearer(token)))?.status).toBe(200)
    await listed.app.shutdown()
  })

  test('enabled: false turns the viewer off; a custom path moves it', async () => {
    const off = await boot({ appEnv: 'local', logViewer: { enabled: false } })
    expect(passedThrough(await off.request(LOCAL))).toBe(true)
    await off.app.shutdown()
    const moved = await boot({ appEnv: 'local', logViewer: { path: '/admin/logs' } })
    expect(passedThrough(await moved.request(LOCAL))).toBe(true)
    expect((await moved.request('http://localhost:3000/admin/logs'))?.status).toBe(200)
    await moved.app.shutdown()
  })

  test('an invalid config/log-viewer.ts fails the boot, naming the setting', async () => {
    await expect(boot({ appEnv: 'local', logViewer: { enabled: 'yes' } })).rejects.toThrow(
      /enabled must be true or false/,
    )
    await expect(boot({ appEnv: 'local', logViewer: { path: '//evil' } })).rejects.toThrow(
      /basePath/,
    )
    const shortToken = 'short' // trufflehog:ignore
    await expect(boot({ appEnv: 'local', logViewer: { token: shortToken } })).rejects.toThrow(
      /at least 32/,
    )
    await expect(boot({ appEnv: 'local', logViewer: { ipAllowList: ['nope'] } })).rejects.toThrow(
      /ipAllowList/,
    )
  })

  test('channels come from the framework log manager; the channel filter narrows files', async () => {
    const { app, logs, request } = await boot({ appEnv: 'local' })
    const line = (msg: string, time: string) => `${JSON.stringify({ time, level: 'info', msg })}\n`
    await writeFile(
      join(logs, 'strutvane-2026-11-15.log'),
      line('main', '2026-11-15T10:00:00.000Z'),
    )
    await writeFile(join(logs, 'payments-2026-11-15.log'), line('paid', '2026-11-15T10:00:01.000Z'))
    const files = (await (await request(`${LOCAL}/api/files`))?.json()) as {
      channels: string[]
      files: { name: string }[]
    }
    expect(files.channels).toEqual(expect.arrayContaining(['payments', 'daily']))
    expect(files.files.map((f) => f.name).sort()).toEqual([
      'payments-2026-11-15.log',
      'strutvane-2026-11-15.log',
    ])
    const paid = (await (await request(`${LOCAL}/api/records?channel=payments`))?.json()) as {
      records: { msg: string }[]
    }
    expect(paid.records.map((r) => r.msg)).toEqual(['paid'])
    const unknown = await request(`${LOCAL}/api/records?channel=nope`)
    expect(unknown?.status).toBe(400)
    expect(await unknown?.json()).toMatchObject({ code: 'invalid_query' })
    await app.shutdown()
  })

  test('without a log manager the viewer still works from LOG_PATH', async () => {
    const { app, request } = await boot({ appEnv: 'local', manager: false })
    expect((await request(LOCAL))?.status).toBe(200)
    await app.shutdown()
  })
})

describe('readConfig and fileChannels', () => {
  test('readConfig accepts absent and well-formed settings and refuses the rest', () => {
    expect(readConfig({ settings: {} })).toEqual({})
    expect(readConfig({ settings: { logViewer: null } })).toEqual({})
    expect(
      readConfig({ settings: { logViewer: { enabled: true, path: '/x', token: undefined } } }),
    ).toEqual({ enabled: true, path: '/x' })
    expect(() => readConfig({ settings: { logViewer: [] } })).toThrow(/object of settings/)
    expect(() => readConfig({ settings: { logViewer: { path: 1 } } })).toThrow(/path/)
    expect(() => readConfig({ settings: { logViewer: { token: 1 } } })).toThrow(/token/)
    expect(() => readConfig({ settings: { logViewer: { ipAllowList: 'x' } } })).toThrow(
      /ipAllowList/,
    )
  })

  test('fileChannels keeps file channels in the default directory only', () => {
    expect(
      fileChannels({
        path: '/l',
        channels: {
          daily: { driver: 'daily', dir: '/l', base: 'strutvane' },
          payments: { driver: 'single', dir: '/l', base: 'payments' },
          elsewhere: { driver: 'single', dir: '/other', base: 'audit' },
          stderr: { driver: 'stderr' },
        },
      }),
    ).toEqual({
      dir: '/l',
      bases: ['strutvane', 'payments'],
      channels: { daily: 'strutvane', payments: 'payments' },
    })
    expect(fileChannels({ path: '/l', channels: { stderr: { driver: 'stderr' } } })).toEqual({
      dir: '/l',
      bases: ['strutvane'],
      channels: {},
    })
  })
})

/**
 * N-04 / D-10: the config file the installer writes, evaluated for real (framework `Env`, real
 * provider boot on the framework release in devDependencies), must give a viewer that opens for
 * an authorised admin in local development and stays closed by default in production.
 */
describe('the installed config/log-viewer.ts, end to end', () => {
  const repo = fileURLToPath(new URL('..', import.meta.url))

  async function installedConfig(env: Record<string, string>): Promise<unknown> {
    // Inside the repo, so the template's `import … from '@strutvane/framework'` resolves.
    const dir = await mkdtemp(join(repo, '.tmp-installed-config-'))
    dirs.push(dir)
    const file = join(dir, 'log-viewer.ts')
    await writeFile(file, CONFIG_TEMPLATE)
    const mod = (await import(pathToFileURL(file).href)) as {
      default: { build: (env: ConfigEnv) => unknown }
    }
    return mod.default.build(new ConfigEnv(env))
  }

  test('the template still writes the placeholder list this suite guards', () => {
    expect(CONFIG_TEMPLATE).toContain('ipAllowList: [] as string[]')
  })

  test('local: opens on loopback out of the box; another machine gets a 404', async () => {
    const logViewer = await installedConfig({ APP_ENV: 'local' })
    expect(logViewer).toMatchObject({ enabled: true, ipAllowList: [] })
    const { app, request } = await boot({ appEnv: 'local', logViewer })
    expect((await request(LOCAL, { clientAddress: '127.0.0.1' }))?.status).toBe(200)
    expect((await request(`${LOCAL}/api/files`, { clientAddress: '::1' }))?.status).toBe(200)
    expect((await request(`${LOCAL}/api/records`, { clientAddress: '127.0.0.1' }))?.status).toBe(
      200,
    )
    expect((await request(LOCAL, { clientAddress: '192.168.1.20' }))?.status).toBe(404)
    await app.shutdown()
  })

  test('local in Docker: the token opens it from the host; nothing else does', async () => {
    const token = 'b'.repeat(48) // trufflehog:ignore
    const env = { APP_ENV: 'local', LOG_VIEWER_TOKEN: token }
    const logViewer = await installedConfig(env)
    // The token stays in .env: the config file only says where it applies.
    expect(JSON.stringify(logViewer)).not.toContain(token)
    expect(logViewer).toMatchObject({ token: { environments: ['local'] } })
    const { app, request } = await boot({ appEnv: 'local', logViewer, options: { env } })
    // What Docker delivers: the bind address in the URL, the browser's Host, the gateway peer.
    const url = 'http://0.0.0.0:3000/_strutvane/logs/api/files'
    const docker = { clientAddress: '172.17.0.1' }
    const host = { host: 'localhost:3000' }
    const bearer = { ...host, authorization: `Bearer ${token}` }
    expect((await request(url, { ...docker, headers: bearer })).status).toBe(200)
    expect(passedThrough(await request(url, { ...docker, headers: host }))).toBe(true)
    await app.shutdown()
  })

  test('D-10: a browser sign-in through Docker works (Origin is compared with Host, not the URL)', async () => {
    const token = 'c'.repeat(48) // trufflehog:ignore
    const env = { APP_ENV: 'local', LOG_VIEWER_TOKEN: token }
    const logViewer = await installedConfig(env)
    const { app, request } = await boot({ appEnv: 'local', logViewer, options: { env } })
    const login = 'http://0.0.0.0:3000/_strutvane/logs/login'
    const browser = {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded',
    }
    // 0.1 answered this with 403 "cross-origin request": the URL's origin was http://0.0.0.0:3000.
    const signedIn = await request(login, {
      clientAddress: '172.17.0.1',
      method: 'POST',
      headers: browser,
      body: new URLSearchParams({ token }).toString(),
    })
    expect(signedIn.status).toBe(303)
    const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    expect(cookie).toMatch(/^sv_log_viewer_session=/)
    const page = await request('http://0.0.0.0:3000/_strutvane/logs', {
      clientAddress: '172.17.0.1',
      headers: { host: 'localhost:3000', cookie },
    })
    expect(page.status).toBe(200)
    // Another site posting the same form is still refused.
    const forged = await request(login, {
      clientAddress: '172.17.0.1',
      method: 'POST',
      headers: { ...browser, origin: 'http://evil.test', 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ token }).toString(),
    })
    expect(forged.headers.get('set-cookie')).toBeNull()
    expect(forged.status).not.toBe(303)
    await app.shutdown()
  })

  test('production: closed by default; the platform admin the gate allows gets in', async () => {
    const logViewer = await installedConfig({ APP_ENV: 'production' })
    const closed = await boot({ appEnv: 'production', logViewer, actor: ADMIN })
    expect((await closed.request(PROD, { clientAddress: '127.0.0.1' }))?.status).toBe(404)
    expect(
      (await closed.request(`${PROD}/api/records`, { clientAddress: '203.0.113.9' }))?.status,
    ).toBe(404)
    await closed.app.shutdown()

    const gate = { authorize: platformGate() }
    const admin = await boot({ appEnv: 'production', logViewer, gate, actor: ADMIN })
    expect(
      (await admin.request(`${PROD}/api/files`, { clientAddress: '203.0.113.9' }))?.status,
    ).toBe(200)
    expect(
      (await admin.request(`${PROD}/api/records`, { clientAddress: '203.0.113.9' }))?.status,
    ).toBe(200)
    await admin.app.shutdown()
    for (const actor of [MEMBER, null]) {
      const other = await boot({ appEnv: 'production', logViewer, gate, actor })
      expect(
        (await other.request(`${PROD}/api/files`, { clientAddress: '203.0.113.9' }))?.status,
      ).toBe(404)
      await other.app.shutdown()
    }
  })
})
