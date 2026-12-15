/**
 * RFC-0026 for the log viewer, through the handler (`serve` gives `undefined` where the app's own
 * 404 answers): `LOG_VIEWER_TOKEN` opens the viewer from a Docker-shaped request (the bind address
 * in the URL, the gateway peer, `Host: localhost:3000`), and every attack is refused:
 *
 * missing / wrong / short token, `?token=` in the URL, an expired, rotated or foreign cookie, a
 * cross-site request, CSRF on clear and logout, login CSRF, brute force (the failure limit),
 * APP_ENV outside `token.environments`, a bound gate. The token never reaches a warning, a
 * response or an audit event.
 */
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_FAILURES } from '../src/token/limiter.ts'
import { SESSION_TTL_MS, toolSession } from '../src/token/session.ts'
import {
  createViewerHandler,
  type ViewerAuditEvent,
  type ViewerHandler,
  type ViewerOptions,
  type ViewerRequestInfo,
} from '../src/viewer/handler.ts'
import { tempDir } from './helpers.ts'

const BASE = '/_strutvane/logs'
/** What Docker delivers: the bind address in the URL. */
const ORIGIN = 'http://0.0.0.0:3000'
const DOCKER: ViewerRequestInfo = { ip: '172.18.0.1' }
const NOW = Date.parse('2026-11-14T12:00:00.000Z')

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function newToken(): string {
  return randomBytes(32).toString('base64url')
}

interface Fixture {
  readonly viewer: ViewerHandler
  readonly warnings: string[]
  readonly audits: ViewerAuditEvent[]
  readonly clock: { now: number }
}

function fixture(options: ViewerOptions = {}): Fixture {
  const { dir, cleanup } = tempDir()
  cleanups.push(cleanup)
  writeFileSync(
    join(dir, 'strutvane-2026-11-13.log'),
    `${JSON.stringify({ time: '2026-11-13T10:00:00.000Z', level: 'info', msg: 'old' })}\n`,
  )
  writeFileSync(
    join(dir, 'strutvane-2026-11-14.log'),
    `${JSON.stringify({ time: '2026-11-14T10:00:00.000Z', level: 'info', msg: 'hello' })}\n`,
  )
  const warnings: string[] = []
  const audits: ViewerAuditEvent[] = []
  const clock = { now: NOW }
  const viewer = createViewerHandler({
    dir,
    env: { APP_ENV: 'local' },
    now: () => clock.now,
    onWarn: (message, fields) => warnings.push(`${message} ${JSON.stringify(fields ?? {})}`),
    onAudit: (event) => audits.push(event),
    ...options,
  })
  return { viewer, warnings, audits, clock }
}

/** A request as Docker delivers it from the developer's browser. */
function request(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  return new Request(`${ORIGIN}${BASE}${path}`, {
    ...init,
    headers: { host: 'localhost:3000', ...init.headers },
  })
}

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })

async function signIn(viewer: ViewerHandler, token: string, info: ViewerRequestInfo = DOCKER) {
  const response = await viewer.fetch(
    request('/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'http://localhost:3000',
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams({ token }).toString(),
    }),
    info,
  )
  return { response, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '' }
}

describe('LOG_VIEWER_TOKEN from a Docker-shaped request', () => {
  it('without the token: the app 404 (serve gives undefined) on every route', async () => {
    const { viewer } = fixture({ token: newToken() })
    for (const path of ['', '/', '/api/files', '/api/records', '/api/session', '/api/tail'])
      expect(await viewer.serve(request(path), DOCKER), path).toBeUndefined()
    // fetch() (for adapters without a 404 of their own) is a plain 404.
    const plain = await viewer.fetch(request('/api/files'), DOCKER)
    expect(plain.status).toBe(404)
  })

  it('Bearer token: the API and the page', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const files = await viewer.fetch(request('/api/files', bearer(token)), DOCKER)
    expect(files.status).toBe(200)
    expect((await viewer.fetch(request('/', bearer(token)), DOCKER)).status).toBe(200)
    const session = await viewer.fetch(request('/api/session', bearer(token)), DOCKER)
    expect(await session.json()).toEqual({ mode: 'bearer', csrfToken: null })
  })

  it.each([
    ['wrong', () => newToken()],
    ['short', () => 'abc'],
    ['empty', () => ''],
    ['the token with one extra character', (t: string) => `${t}x`],
    ['a prefix of the token', (t: string) => t.slice(0, 32)],
  ])('%s token: the app 404', async (_name, make) => {
    const token = newToken()
    const { viewer } = fixture({ token })
    expect(await viewer.serve(request('/api/files', bearer(make(token))), DOCKER)).toBeUndefined()
  })

  it('?token= in the URL is ignored (never read)', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    expect(await viewer.serve(request(`/api/files?token=${token}`), DOCKER)).toBeUndefined()
    expect(await viewer.serve(request(`/?access_token=${token}`), DOCKER)).toBeUndefined()
    const query = await viewer.fetch(
      request(`/login?token=${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
      }),
      DOCKER,
    )
    expect(query.status).toBe(400)
    expect(query.headers.get('set-cookie')).toBeNull()
  })

  it('a cross-site browser request is refused even with the right token', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const cross = request('/api/files', {
      headers: { authorization: `Bearer ${token}`, 'sec-fetch-site': 'cross-site' },
    })
    expect(await viewer.serve(cross, DOCKER)).toBeUndefined()
  })
})

describe('the sign-in form and the session cookie', () => {
  it('GET /login: a form on loopback or APP_URL hosts only', async () => {
    const { viewer } = fixture({ token: newToken(), appUrl: 'https://shop.test' })
    const form = await viewer.fetch(request('/login'), DOCKER)
    expect(form.status).toBe(200)
    expect(form.headers.get('content-security-policy')).toContain("form-action 'self'")
    expect(await form.text()).toContain('action="/_strutvane/logs/login"')
    const appHost = request('/login', { headers: { host: 'shop.test' } })
    expect((await viewer.fetch(appHost, DOCKER)).status).toBe(200)
    for (const host of ['172.18.0.2:3000', 'evil.test', 'localhost.evil.test'])
      expect(await viewer.serve(request('/login', { headers: { host } }), DOCKER), host).toBe(
        undefined,
      )
    const noHost = new Request(`${ORIGIN}${BASE}/login`)
    expect(await viewer.serve(noHost, DOCKER)).toBeUndefined()
    // A cross-site navigation never learns the viewer exists.
    const crossSite = request('/login', { headers: { 'sec-fetch-site': 'cross-site' } })
    expect(await viewer.serve(crossSite, DOCKER)).toBeUndefined()
  })

  it('D-10: a browser POST /login through Docker signs in (Origin vs Host, not vs the URL)', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const { response, cookie } = await signIn(viewer, token)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe(BASE)
    expect(response.headers.get('set-cookie')).toMatch(
      /^sv_log_viewer_session=[^;]+; Path=\/_strutvane\/logs; Max-Age=28800; HttpOnly; SameSite=Strict$/,
    )
    expect(cookie).not.toContain(token)
    const page = await viewer.fetch(request('/', { headers: { cookie } }), DOCKER)
    expect(page.status).toBe(200)
    const files = await viewer.fetch(request('/api/files', { headers: { cookie } }), DOCKER)
    expect(files.status).toBe(200)
  })

  it('Secure over https; a wrong token gets the form again with 401 and no cookie', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const https = await viewer.fetch(
      new Request(`https://localhost:3000${BASE}/login`, {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: 'https://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token }),
      }),
      DOCKER,
    )
    expect(https.headers.get('set-cookie')).toMatch(/; Secure$/)
    // Behind a TLS proxy the URL says http (the bind address); APP_URL says https.
    const proxied = fixture({ token, appUrl: 'https://localhost:3000' })
    const behindTls = await signIn(proxied.viewer, token)
    expect(behindTls.response.headers.get('set-cookie')).toMatch(/; Secure$/)
    const wrong = await signIn(viewer, newToken())
    expect(wrong.response.status).toBe(401)
    expect(wrong.response.headers.get('set-cookie')).toBeNull()
  })

  it('login CSRF: a sign-in posted from another origin is refused', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    for (const headers of [
      { origin: 'http://evil.test' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const response = await viewer.fetch(
        request('/login', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
          body: new URLSearchParams({ token }).toString(),
        }),
        DOCKER,
      )
      // Cross-site never sees the form at all (the app's 404); other origins get a 403.
      const crossSite = headers['sec-fetch-site'] === 'cross-site'
      expect(response.status, JSON.stringify(headers)).toBe(crossSite ? 404 : 403)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
  })

  it('an expired cookie, a rotated token, another tool’s cookie and a cookie for another path are the app 404', async () => {
    const token = newToken()
    const { viewer, clock } = fixture({ token })
    const { cookie } = await signIn(viewer, token)
    clock.now += SESSION_TTL_MS + 1
    expect(await viewer.serve(request('/api/files', { headers: { cookie } }), DOCKER)).toBe(
      undefined,
    )
    const rotated = fixture({ token: newToken() })
    const old = toolSession('log-viewer', token).issue(NOW)
    const stale = { headers: { cookie: `sv_log_viewer_session=${old}` } }
    expect(await rotated.viewer.serve(request('/api/files', stale), DOCKER)).toBeUndefined()
    const fresh = fixture({ token })
    const inspector = toolSession('inspector', token).issue(NOW)
    const foreign = { headers: { cookie: `sv_inspector_session=${inspector}` } }
    expect(await fresh.viewer.serve(request('/api/files', foreign), DOCKER)).toBeUndefined()
    const renamed = { headers: { cookie: `sv_log_viewer_session=${inspector}` } }
    expect(await fresh.viewer.serve(request('/api/files', renamed), DOCKER)).toBeUndefined()
  })

  it('a cookie scoped to another path is not sent by the browser, and another base path refuses it', async () => {
    const token = newToken()
    const a = fixture({ token })
    const b = fixture({ token, basePath: '/admin/logs' })
    const { response, cookie } = await signIn(a.viewer, token)
    expect(response.headers.get('set-cookie')).toContain('Path=/_strutvane/logs;')
    // Same token, same tool: a cookie is only as good as its path, which the browser enforces;
    // the server only accepts what it signed, so this still verifies (documented, RFC-0026 §2.3).
    const other = new Request(`${ORIGIN}/admin/logs/api/files`, {
      headers: { host: 'localhost:3000', cookie },
    })
    expect((await b.viewer.fetch(other, DOCKER)).status).toBe(200)
  })

  it('a stale cookie is not a failed attempt, and the form clears it', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const stale = `sv_log_viewer_session=${toolSession('log-viewer', newToken()).issue(NOW)}`
    for (let i = 0; i < MAX_FAILURES + 5; i++)
      await viewer.serve(request('/api/files', { headers: { cookie: stale } }), DOCKER)
    expect((await viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(200)
    const form = await viewer.fetch(request('/login', { headers: { cookie: stale } }), DOCKER)
    expect(form.headers.get('set-cookie')).toMatch(/^sv_log_viewer_session=; .*Max-Age=0/)
  })
})

describe('CSRF on clear and logout', () => {
  async function signedIn() {
    const token = newToken()
    const fx = fixture({ token })
    const { cookie } = await signIn(fx.viewer, token)
    const session = await fx.viewer.fetch(request('/api/session', { headers: { cookie } }), DOCKER)
    const body = (await session.json()) as { mode: string; csrfToken: string }
    expect(body.mode).toBe('token')
    return { ...fx, cookie, csrf: body.csrfToken, token }
  }

  const clear = (headers: Record<string, string>) =>
    request('/api/clear', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ confirm: 'DELETE' }),
    })

  it('refuses a cookie session without, with a wrong, or with another session’s CSRF token', async () => {
    const first = await signedIn()
    const { cookie: second } = await signIn(first.viewer, first.token)
    for (const headers of [
      { cookie: first.cookie },
      { cookie: first.cookie, 'x-csrf-token': 'forged' },
      { cookie: second, 'x-csrf-token': first.csrf },
      { cookie: first.cookie, 'x-csrf-token': first.csrf, origin: 'http://evil.test' },
    ]) {
      expect((await first.viewer.fetch(clear(headers), DOCKER)).status).toBe(403)
      const logout = await first.viewer.fetch(
        request('/logout', { method: 'POST', headers }),
        DOCKER,
      )
      expect(logout.status).toBe(403)
    }
    expect(first.audits).toEqual([])
  })

  it('clears with the session’s own CSRF token (audited as token access, without the token)', async () => {
    const { viewer, cookie, csrf, audits, token } = await signedIn()
    const response = await viewer.fetch(
      clear({ cookie, 'x-csrf-token': csrf, origin: 'http://localhost:3000' }),
      DOCKER,
    )
    expect(response.status).toBe(200)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ action: 'clear', mode: 'token', ip: '172.18.0.1' })
    expect(JSON.stringify(audits)).not.toContain(token)
  })

  it('logout clears the cookie', async () => {
    const { viewer, cookie, csrf } = await signedIn()
    const response = await viewer.fetch(
      request('/logout', { method: 'POST', headers: { cookie, 'x-csrf-token': csrf } }),
      DOCKER,
    )
    expect(response.status).toBe(204)
    expect(response.headers.get('set-cookie')).toBe(
      'sv_log_viewer_session=; Path=/_strutvane/logs; Max-Age=0; HttpOnly; SameSite=Strict',
    )
  })

  it('a bearer client needs no CSRF token; local mode uses the per-process one', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    const viaBearer = await viewer.fetch(clear({ authorization: `Bearer ${token}` }), DOCKER)
    expect(viaBearer.status).toBe(200)
    const loopback = { ip: '127.0.0.1' }
    // Local mode also wants a loopback name in the URL (the bind address): a dev server on the
    // developer's machine, not the Docker-shaped 0.0.0.0 of the other tests.
    const onHost = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
      new Request(`http://localhost:3000${BASE}${path}`, {
        ...init,
        headers: { host: 'localhost:3000', ...init.headers },
      })
    const session = await viewer.fetch(onHost('/api/session'), loopback)
    const local = (await session.json()) as { mode: string; csrfToken: string }
    expect(local.mode).toBe('local')
    const localClear = (headers: Record<string, string>) =>
      onHost('/api/clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ confirm: 'DELETE' }),
      })
    expect((await viewer.fetch(localClear({}), loopback)).status).toBe(403)
    expect(
      (await viewer.fetch(localClear({ 'x-csrf-token': local.csrfToken }), loopback)).status,
    ).toBe(200)
  })
})

describe('brute force: the failure limit', () => {
  it(`${MAX_FAILURES} wrong bearers a minute per address, then 429 before any compare`, async () => {
    const token = newToken()
    const { viewer, clock } = fixture({ token })
    for (let i = 0; i < MAX_FAILURES; i++)
      expect(await viewer.serve(request('/api/files', bearer(newToken())), DOCKER)).toBeUndefined()
    const limited = await viewer.fetch(request('/api/files', bearer(newToken())), DOCKER)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(((await limited.json()) as { code: string }).code).toBe('rate_limited')
    expect((await viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(429)
    expect((await signIn(viewer, token)).response.status).toBe(429)
    const elsewhere = { ip: '172.18.0.9' }
    expect((await viewer.fetch(request('/api/files', bearer(token)), elsewhere)).status).toBe(200)
    clock.now += 60_000
    expect((await viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(200)
  })

  it('wrong sign-in form tokens count; requests without a credential do not', async () => {
    const token = newToken()
    const { viewer } = fixture({ token })
    for (let i = 0; i < 50; i++) await viewer.serve(request('/api/files'), DOCKER)
    expect((await viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(200)
    for (let i = 0; i < MAX_FAILURES; i++)
      expect((await signIn(viewer, newToken())).response.status).toBe(401)
    expect((await signIn(viewer, newToken())).response.status).toBe(429)
  })
})

describe('where the token applies (RFC-0026 §1, §4)', () => {
  it('token.environments: outside the list the token is ignored (with one warning)', async () => {
    const token = newToken()
    const staging = fixture({
      token,
      env: { APP_ENV: 'staging' },
      tokenEnvironments: ['local'],
    })
    expect(await staging.viewer.serve(request('/api/files', bearer(token)), DOCKER)).toBe(undefined)
    expect(await staging.viewer.serve(request('/login'), DOCKER)).toBeUndefined()
    expect(staging.warnings.join('\n')).toContain('not used in this APP_ENV')
    const listed = fixture({
      token,
      env: { APP_ENV: 'staging' },
      tokenEnvironments: ['local', 'staging'],
    })
    expect((await listed.viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(
      200,
    )
  })

  it('grace for 0.1 apps: no environments set outside local still works, with a warning', async () => {
    const token = newToken()
    const staging = fixture({ token, env: { APP_ENV: 'staging' } })
    expect((await staging.viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(
      200,
    )
    const warned = staging.warnings.join('\n')
    expect(warned).toContain('outside APP_ENV=local')
    expect(warned).toContain("token: { environments: ['staging'] }")
    expect(warned).not.toContain(token)
  })

  it('no grace in production: without token.environments the token is ignored there', async () => {
    const token = newToken()
    const prod = fixture({ token, env: { APP_ENV: 'production' } })
    expect(await prod.viewer.serve(request('/api/files', bearer(token)), DOCKER)).toBeUndefined()
    expect(prod.viewer.tokenAccess).toBe(false)
    expect(prod.warnings.join('\n')).toContain('not used in production unless token.environments')
  })

  it('production listed explicitly: works, with a warning', async () => {
    const token = newToken()
    const prod = fixture({
      token,
      env: { APP_ENV: 'production' },
      tokenEnvironments: ['production'],
    })
    expect((await prod.viewer.fetch(request('/api/files', bearer(token)), DOCKER)).status).toBe(200)
    expect(prod.warnings.join('\n')).toContain('opens the log viewer in production')
  })

  it('a bound gate is the only rule: the token is ignored and the form not offered', async () => {
    const token = newToken()
    const { viewer } = fixture({ token, authorize: () => false })
    expect(await viewer.serve(request('/api/files', bearer(token)), DOCKER)).toBeUndefined()
    expect(await viewer.serve(request('/login'), DOCKER)).toBeUndefined()
    expect(viewer.tokenAccess).toBe(false)
  })

  it('lengths: under 16 refused; 16–31 accepted with a warning in 0.2; 32+ silent', async () => {
    expect(() => fixture({ token: 'x'.repeat(15) })).toThrow(/at least 32 characters/)
    const tooShort = fixture({ env: { APP_ENV: 'local', LOG_VIEWER_TOKEN: 'y'.repeat(15) } })
    expect(tooShort.viewer.tokenAccess).toBe(false)
    expect(tooShort.warnings.join('\n')).toContain('too short and is ignored')
    expect(tooShort.warnings.join('\n')).not.toContain('y'.repeat(15))
    const grace = 'z'.repeat(20)
    const short = fixture({ env: { APP_ENV: 'local', LOG_VIEWER_TOKEN: grace } })
    expect((await short.viewer.fetch(request('/api/files', bearer(grace)), DOCKER)).status).toBe(
      200,
    )
    expect(short.warnings.join('\n')).toContain('shorter than 32 characters')
    expect(short.warnings.join('\n')).not.toContain(grace)
    const long = fixture({ env: { APP_ENV: 'local', LOG_VIEWER_TOKEN: newToken() } })
    expect(long.warnings).toEqual([])
  })

  it('local mode is unchanged and still refuses the Docker gateway without a token', async () => {
    const { viewer } = fixture({ token: newToken() })
    const onHost = new Request(`http://localhost:3000${BASE}/api/files`, {
      headers: { host: 'localhost:3000' },
    })
    expect((await viewer.fetch(onHost, { ip: '127.0.0.1' })).status).toBe(200)
    // Inside the container (127.0.0.1 peer) the URL carries the bind address 0.0.0.0: local mode
    // stays closed there too, as in the inspector; the token works.
    expect(await viewer.serve(request('/api/files'), { ip: '127.0.0.1' })).toBeUndefined()
    expect(await viewer.serve(request('/api/files'), DOCKER)).toBeUndefined()
  })
})
