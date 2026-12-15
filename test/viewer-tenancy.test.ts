/**
 * Tenant isolation in the viewer, as a table: (platform admin, tenant-A admin, tenant-A user,
 * anonymous) × (records, download, tail, files, clear), over log files that hold two tenants'
 * records and platform records.
 *
 * The rules under test:
 * - `platformGate()` admits only platform actors (no `tenantId`) with `system.logs` (or, without a
 *   PermissionProvider, the platform `admin` role). A tenant's own `admin` never qualifies.
 * - Whatever a gate lets in, an actor with a `tenantId` sees only records with that `tenantId`,
 *   sees days (not file names or sizes) and can't clear, with or without `scopeRecords`.
 * - `scopeRecords` gets `{ actor, ip }` and can only narrow the tenant scope.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Actor, Decision, Permission } from '@strutvane/framework/contracts'
import { afterEach, describe, expect, test } from 'vitest'
import {
  type AuthorizeFn,
  actorTenant,
  isPlatformActor,
  LOG_VIEWER_PERMISSION,
  platformGate,
  type ViewerPermissions,
} from '../src/viewer/access.ts'
import type { ViewerAuditEvent, ViewerOptions } from '../src/viewer/handler.ts'
import { createViewerHandler, sleep, tempDir } from './helpers.ts'

const NOW = Date.parse('2026-11-14T12:00:00.000Z')
const BASE = 'https://app.example.test/_strutvane/logs'
const TOKEN = 'correct-horse-battery-staple' // trufflehog:ignore
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

const PLATFORM_ADMIN: Actor = { id: 'p1', type: 'user', roles: ['admin'], attrs: {} }
const TENANT_ADMIN: Actor = {
  id: 'a1',
  type: 'user',
  tenantId: 'acme',
  roles: ['admin'],
  attrs: {},
}
const TENANT_USER: Actor = {
  id: 'a2',
  type: 'user',
  tenantId: 'acme',
  roles: ['member'],
  attrs: {},
}

type Who = 'platform admin' | 'tenant-A admin' | 'tenant-A user' | 'anonymous'
const ACTORS: ReadonlyArray<readonly [Who, Actor | null]> = [
  ['platform admin', PLATFORM_ADMIN],
  ['tenant-A admin', TENANT_ADMIN],
  ['tenant-A user', TENANT_USER],
  ['anonymous', null],
]

function line(rec: Record<string, unknown>): string {
  return `${JSON.stringify({ time: '2026-11-14T10:00:00.000Z', level: 'info', msg: 'm', ...rec })}\n`
}

/** Two days of records from tenant `acme`, tenant `globex` and the platform itself. */
function fixture(): string {
  const t = tempDir()
  cleanups.push(t.cleanup)
  writeFileSync(
    join(t.dir, 'strutvane-2026-11-13.log'),
    line({ time: '2026-11-13T09:00:00.000Z', msg: 'acme old', tenantId: 'acme' }) +
      line({ time: '2026-11-13T09:01:00.000Z', msg: 'globex old', tenantId: 'globex' }),
  )
  writeFileSync(
    join(t.dir, 'strutvane-2026-11-14.log'),
    line({ time: '2026-11-14T10:00:00.000Z', msg: 'acme invoice', tenantId: 'acme' }) +
      line({ time: '2026-11-14T10:01:00.000Z', msg: 'globex payroll', tenantId: 'globex' }) +
      line({ time: '2026-11-14T10:02:00.000Z', msg: 'platform boot' }) +
      // Look-alikes: a tenant id that differs only by case or padding is another tenant.
      line({ time: '2026-11-14T10:03:00.000Z', msg: 'case look-alike', tenantId: 'ACME' }) +
      line({ time: '2026-11-14T10:04:00.000Z', msg: 'padded look-alike', tenantId: 'acme ' }) +
      line({ time: '2026-11-14T10:05:00.000Z', msg: 'numeric id', tenantId: 7 }),
  )
  return t.dir
}

/** The tenant ids a response body shows (records, NDJSON lines or SSE events). */
function tenantsIn(text: string): Set<unknown> {
  const out = new Set<unknown>()
  for (const raw of text.split('\n')) {
    const json = raw.startsWith('data: ') ? raw.slice(6) : raw
    if (!json.startsWith('{')) continue
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null) continue
    const records: unknown = Reflect.get(parsed, 'records')
    const list = Array.isArray(records) ? records : [parsed]
    for (const r of list)
      out.add(typeof r === 'object' && r !== null ? Reflect.get(r, 'tenantId') : r)
  }
  return out
}

async function readTail(res: Response, until: (text: string) => boolean): Promise<string> {
  const reader = res.body?.getReader()
  if (reader === undefined) return ''
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + 5_000
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined
  while (!until(text) && Date.now() < deadline) {
    pending ??= reader.read()
    const r = await Promise.race([pending, sleep(50).then(() => undefined)])
    if (r === undefined) continue
    pending = undefined
    if (r.done) break
    text += decoder.decode(r.value)
  }
  await reader.cancel()
  return text
}

interface Outcome {
  readonly records: number
  readonly recordTenants: Set<unknown>
  readonly download: number
  readonly downloadTenants: Set<unknown>
  readonly tail: number
  readonly tailTenants: Set<unknown>
  readonly files: number
  readonly fileNames: boolean
  readonly clear: number
  readonly olderFileKept: boolean
}

/** Run every route for one actor against a fresh log directory. */
async function exercise(actor: Actor | null, options: ViewerOptions): Promise<Outcome> {
  const dir = fixture()
  const v = createViewerHandler({ dir, env: {}, now: () => NOW, tailPollMs: 20, ...options })
  const info = { actor, ip: '192.0.2.10' }
  const get = (path: string) => v.fetch(new Request(`${BASE}${path}`), info)

  const records = await get('/api/records?limit=500')
  const recordTenants = records.status === 200 ? tenantsIn(await records.text()) : new Set()
  const download = await get('/api/download?day=2026-11-14')
  const downloadTenants = download.status === 200 ? tenantsIn(await download.text()) : new Set()

  const tail = await get('/api/tail')
  let tailTenants = new Set<unknown>()
  if (tail.status === 200) {
    const done = readTail(tail, (text) => text.includes('tail-end'))
    await sleep(60)
    await appendFile(
      join(dir, 'strutvane-2026-11-14.log'),
      line({ msg: 'tail globex', tenantId: 'globex' }) +
        line({ msg: 'tail platform' }) +
        line({ msg: 'tail acme', tenantId: 'acme' }) +
        line({ msg: 'tail-end', tenantId: 'acme' }) +
        line({ msg: 'tail-end', tenantId: 'globex' }),
    )
    tailTenants = tenantsIn(await done)
  } else {
    await tail.body?.cancel()
  }

  const files = await get('/api/files')
  const filesBody = files.status === 200 ? await files.text() : ''

  const session = await get('/api/session')
  const csrf =
    session.status === 200
      ? String(Reflect.get((await session.json()) as object, 'csrfToken'))
      : 'none'
  const clear = await v.fetch(
    new Request(`${BASE}/api/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ confirm: 'DELETE' }),
    }),
    info,
  )
  return {
    records: records.status,
    recordTenants,
    download: download.status,
    downloadTenants,
    tail: tail.status,
    tailTenants,
    files: files.status,
    fileNames: filesBody.includes('strutvane-2026'),
    clear: clear.status,
    olderFileKept: existsSync(join(dir, 'strutvane-2026-11-13.log')),
  }
}

const ALL_TENANTS = new Set(['acme', 'globex', undefined, 'ACME', 'acme ', 7])

describe('platformGate() (the documented default gate)', () => {
  const expected: Record<Who, 'full' | 'hidden'> = {
    'platform admin': 'full',
    'tenant-A admin': 'hidden',
    'tenant-A user': 'hidden',
    anonymous: 'hidden',
  }
  for (const [who, actor] of ACTORS) {
    test(`${who}: ${expected[who]}`, async () => {
      const out = await exercise(actor, { authorize: platformGate() })
      if (expected[who] === 'hidden') {
        expect(out).toMatchObject({
          records: 404,
          download: 404,
          tail: 404,
          files: 404,
          clear: 404,
          olderFileKept: true,
        })
        return
      }
      expect(out.records).toBe(200)
      expect(out.recordTenants).toEqual(ALL_TENANTS)
      expect(out.download).toBe(200)
      expect(out.downloadTenants).toEqual(ALL_TENANTS)
      expect(out.tail).toBe(200)
      expect(out.tailTenants).toEqual(new Set(['globex', undefined, 'acme']))
      expect(out.files).toBe(200)
      expect(out.fileNames).toBe(true)
      expect(out.clear).toBe(200)
      expect(out.olderFileKept).toBe(false)
    })
  }
})

/**
 * Gates that let tenant actors in (a role-only check, a gate that allows everyone, local
 * development, the viewer token), with and without `scopeRecords`: a tenant actor is still held to
 * its own tenant's records and can't clear.
 */
describe('a tenant actor is held to its tenant whatever lets it in', () => {
  const roleOnly: AuthorizeFn = (_request, { actor }) => actor?.roles.includes('admin') === true
  const everyone: AuthorizeFn = () => true
  const configs: ReadonlyArray<readonly [string, ViewerOptions]> = [
    ['a role-only gate', { authorize: roleOnly }],
    ['a gate that allows everyone', { authorize: everyone }],
    ['scopeRecords returning no filter', { authorize: everyone, scopeRecords: () => undefined }],
    ['scopeRecords returning match-all', { authorize: everyone, scopeRecords: () => () => true }],
    [
      'scopeRecords asking for another tenant',
      { authorize: everyone, scopeRecords: () => (r) => r.tenantId === 'globex' },
    ],
    ['the viewer token', { token: TOKEN }],
  ]
  for (const [name, options] of configs) {
    for (const [who, actor] of ACTORS.filter(([, a]) => actorTenant(a) !== undefined)) {
      test(`${who} via ${name}`, async () => {
        const out =
          options.token === undefined
            ? await exercise(actor, options)
            : await exerciseWithBearer(actor, options)
        if (out.records === 404) {
          // A gate that refuses this actor: nothing at all.
          expect(out).toMatchObject({ download: 404, tail: 404, files: 404, clear: 404 })
          expect(out.olderFileKept).toBe(true)
          return
        }
        expect(out.records).toBe(200)
        const own =
          name === 'scopeRecords asking for another tenant' ? new Set() : new Set(['acme'])
        expect(out.recordTenants).toEqual(own)
        expect(out.download).toBe(200)
        expect(out.downloadTenants).toEqual(own)
        expect(out.tail).toBe(200)
        expect(out.tailTenants).toEqual(own)
        expect(out.files).toBe(200)
        expect(out.fileNames).toBe(false)
        expect(out.clear).toBe(403)
        expect(out.olderFileKept).toBe(true)
      })
    }
  }

  test('local development on loopback: a signed-in tenant actor is still scoped', async () => {
    const dir = fixture()
    const v = createViewerHandler({ dir, env: { APP_ENV: 'local' }, now: () => NOW })
    const res = await v.fetch(new Request('http://localhost:3000/_strutvane/logs/api/records'), {
      actor: TENANT_USER,
      ip: '127.0.0.1',
    })
    expect(res.status).toBe(200)
    expect(tenantsIn(await res.text())).toEqual(new Set(['acme']))
  })

  test('the role-only gate refuses a tenant member and anonymous; lets the platform admin see all', async () => {
    const roleOnlyGate: ViewerOptions = { authorize: roleOnly }
    expect((await exercise(TENANT_USER, roleOnlyGate)).records).toBe(404)
    expect((await exercise(null, roleOnlyGate)).records).toBe(404)
    const platform = await exercise(PLATFORM_ADMIN, roleOnlyGate)
    expect(platform.recordTenants).toEqual(ALL_TENANTS)
    expect(platform.clear).toBe(200)
  })
})

/** The token run: the same table, the request carrying the bearer token as well as the actor. */
async function exerciseWithBearer(actor: Actor | null, options: ViewerOptions): Promise<Outcome> {
  const dir = fixture()
  const v = createViewerHandler({ dir, env: {}, now: () => NOW, tailPollMs: 20, ...options })
  const info = { actor, ip: '192.0.2.10' }
  const get = (path: string) =>
    v.fetch(new Request(`${BASE}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }), info)
  const records = await get('/api/records?limit=500')
  const download = await get('/api/download?day=2026-11-14')
  const tail = await get('/api/tail')
  let tailTenants = new Set<unknown>()
  if (tail.status === 200) {
    const done = readTail(tail, (text) => text.includes('tail-end'))
    await sleep(60)
    await appendFile(
      join(dir, 'strutvane-2026-11-14.log'),
      line({ msg: 'tail globex', tenantId: 'globex' }) +
        line({ msg: 'tail-end', tenantId: 'acme' }),
    )
    tailTenants = tenantsIn(await done)
  }
  const files = await get('/api/files')
  const filesBody = await files.text()
  const session = (await (await get('/api/session')).json()) as { csrfToken?: string }
  const clear = await v.fetch(
    new Request(`${BASE}/api/clear`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'x-csrf-token': session.csrfToken ?? '',
      },
      body: JSON.stringify({ confirm: 'DELETE' }),
    }),
    info,
  )
  return {
    records: records.status,
    recordTenants: tenantsIn(await records.text()),
    download: download.status,
    downloadTenants: tenantsIn(await download.text()),
    tail: tail.status,
    tailTenants,
    files: files.status,
    fileNames: filesBody.includes('strutvane-2026'),
    clear: clear.status,
    olderFileKept: existsSync(join(dir, 'strutvane-2026-11-13.log')),
  }
}

describe('platformGate with a PermissionProvider', () => {
  /** A deny-by-default provider that grants `system.logs` to the listed actor ids only. */
  function permissions(granted: readonly string[], calls: string[] = []): ViewerPermissions {
    return {
      async can(actor: Actor | null, action: Permission): Promise<Decision> {
        calls.push(`${actor?.id ?? 'anonymous'}:${action}`)
        const allowed =
          actor !== null && action === LOG_VIEWER_PERMISSION && granted.includes(actor.id)
        return { allowed, reason: allowed ? 'allow:test' : 'default-deny' }
      },
    }
  }

  test('asks for system.logs; a platform actor without it is refused even with the admin role', async () => {
    const dir = fixture()
    const v = createViewerHandler({ dir, env: {}, authorize: platformGate() })
    const calls: string[] = []
    const url = `${BASE}/api/records`
    const granted = permissions(['p1'], calls)
    expect(
      (await v.fetch(new Request(url), { actor: PLATFORM_ADMIN, permissions: granted })).status,
    ).toBe(200)
    expect(calls).toEqual(['p1:system.logs'])
    expect(
      (await v.fetch(new Request(url), { actor: PLATFORM_ADMIN, permissions: permissions([]) }))
        .status,
    ).toBe(404)
    // A non-admin platform operator holding the permission is let in.
    const operator: Actor = { id: 'p2', type: 'user', roles: ['operator'], attrs: {} }
    expect(
      (await v.fetch(new Request(url), { actor: operator, permissions: permissions(['p2']) }))
        .status,
    ).toBe(200)
  })

  test('a tenant actor is refused before the provider is asked, even if it would grant', async () => {
    const calls: string[] = []
    const v = createViewerHandler({ dir: fixture(), env: {}, authorize: platformGate() })
    for (const actor of [TENANT_ADMIN, TENANT_USER]) {
      const res = await v.fetch(new Request(`${BASE}/api/records`), {
        actor,
        permissions: permissions([actor.id], calls),
      })
      expect(res.status).toBe(404)
    }
    expect(calls).toEqual([])
  })

  test('a provider that throws, or a decision that is not a literal allow, refuses', async () => {
    const where: string[] = []
    const v = createViewerHandler({
      dir: fixture(),
      env: {},
      authorize: platformGate(),
      onError: (_error, point) => where.push(point),
    })
    const throwing: ViewerPermissions = {
      can: () => Promise.reject(new Error('provider down')),
    }
    expect(
      (
        await v.fetch(new Request(`${BASE}/api/records`), {
          actor: PLATFORM_ADMIN,
          permissions: throwing,
        })
      ).status,
    ).toBe(500) // refused, and reported: a failing provider is an outage, not a "no"
    expect(where).toEqual(['authorize'])
    // Signed out, the gate never asks the provider: still a plain 404 (no probing for the viewer).
    expect(
      (await v.fetch(new Request(`${BASE}/api/records`), { actor: null, permissions: throwing }))
        .status,
    ).toBe(404)
    const truthy: ViewerPermissions = {
      can: async () => ({ allowed: 1 as unknown as boolean, reason: 'odd' }),
    }
    expect(
      (
        await v.fetch(new Request(`${BASE}/api/records`), {
          actor: PLATFORM_ADMIN,
          permissions: truthy,
        })
      ).status,
    ).toBe(404)
  })

  test('custom platform roles without a provider', async () => {
    const gate = platformGate({ roles: ['operator'] })
    const ctx = (actor: Actor | null) => gate(new Request(BASE), { actor })
    expect(await ctx({ id: 'p', type: 'user', roles: ['operator'], attrs: {} })).toBe(true)
    expect(await ctx(PLATFORM_ADMIN)).toBe(false)
    expect(await ctx({ ...TENANT_USER, roles: ['operator'] })).toBe(false)
    expect(await ctx(null)).toBe(false)
  })

  test('actorTenant and isPlatformActor treat any present tenantId as a tenant (fail closed)', () => {
    expect(actorTenant(null)).toBeUndefined()
    expect(actorTenant(PLATFORM_ADMIN)).toBeUndefined()
    expect(actorTenant(TENANT_USER)).toBe('acme')
    expect(actorTenant({ ...PLATFORM_ADMIN, tenantId: '' })).toBe('')
    expect(isPlatformActor({ ...PLATFORM_ADMIN, tenantId: '' })).toBe(false)
    expect(isPlatformActor(null)).toBe(false)
    expect(isPlatformActor(PLATFORM_ADMIN)).toBe(true)
  })

  test('an empty-string tenantId is a tenant: it sees only records with an empty tenantId', async () => {
    const v = createViewerHandler({ dir: fixture(), env: {}, authorize: () => true })
    const res = await v.fetch(new Request(`${BASE}/api/records`), {
      actor: { ...TENANT_USER, tenantId: '' },
    })
    expect(tenantsIn(await res.text())).toEqual(new Set())
  })
})

describe('scopeRecords gets the actor and the ip, and audits name the caller', () => {
  test('the scope hook receives { actor, ip, permissions } and can narrow a tenant further', async () => {
    const seen: unknown[] = []
    const dir = fixture()
    const v = createViewerHandler({
      dir,
      env: {},
      authorize: () => true,
      scopeRecords: (_request, context) => {
        seen.push(context)
        return (r) => r.msg !== 'acme invoice'
      },
    })
    const permissions: ViewerPermissions = {
      can: async () => ({ allowed: false, reason: 'default-deny' }),
    }
    const res = await v.fetch(new Request(`${BASE}/api/records`), {
      actor: TENANT_USER,
      ip: '192.0.2.10',
      permissions,
    })
    const body = (await res.json()) as { records: Array<{ msg: string }> }
    expect(body.records.map((r) => r.msg)).toEqual(['acme old'])
    expect(seen).toEqual([{ actor: TENANT_USER, ip: '192.0.2.10', permissions }])
  })

  test('download and clear audit events carry actor, tenant, mode and scope', async () => {
    const events: ViewerAuditEvent[] = []
    const dir = fixture()
    const v = createViewerHandler({
      dir,
      env: {},
      now: () => NOW,
      authorize: () => true,
      onAudit: (e) => events.push(e),
    })
    await (
      await v.fetch(new Request(`${BASE}/api/download?day=2026-11-14&format=csv`), {
        actor: TENANT_USER,
        ip: '192.0.2.10',
      })
    ).text()
    const session = (await (
      await v.fetch(new Request(`${BASE}/api/session`), { actor: PLATFORM_ADMIN })
    ).json()) as { csrfToken: string }
    await v.fetch(
      new Request(`${BASE}/api/clear`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': session.csrfToken },
        body: JSON.stringify({ confirm: 'DELETE' }),
      }),
      { actor: PLATFORM_ADMIN },
    )
    expect(events).toEqual([
      {
        action: 'download',
        time: '2026-11-14T12:00:00.000Z',
        day: '2026-11-14',
        format: 'csv',
        mode: 'authorize',
        scoped: true,
        ip: '192.0.2.10',
        actorId: 'a2',
        tenantId: 'acme',
      },
      {
        action: 'clear',
        time: '2026-11-14T12:00:00.000Z',
        deleted: ['strutvane-2026-11-13.log'],
        mode: 'authorize',
        scoped: false,
        ip: '127.0.0.1',
        actorId: 'p1',
      },
    ])
  })
})
