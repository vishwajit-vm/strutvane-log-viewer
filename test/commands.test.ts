/**
 * `node strut log-viewer:token` (RFC-0026 §6) through the framework's real CLI runner, against a
 * temp project with real `.env` files: it replaces the token, prints only the key name, keeps
 * `.env.example` empty, and `--show` is refused unless the output is an interactive terminal.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '@strutvane/framework/console'
import { afterEach, describe, expect, it } from 'vitest'
import commands from '../src/commands.ts'
import { tempDir } from './helpers.ts'

const TOKEN_ENV_KEY = 'LOG_VIEWER_TOKEN'

interface Ran {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const COMMAND = 'log-viewer:token'
const OLD = randomBytes(32).toString('base64url')

function project(): string {
  const { dir: root, cleanup } = tempDir('lv-cmd-')
  cleanups.push(cleanup)
  writeFileSync(join(root, 'strut.js'), '')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', private: true }))
  writeFileSync(
    join(root, '.env'),
    `APP_NAME=Shop\n# ─── Log viewer (@strutvane/log-viewer) ───\nLOG_VIEWER_ENABLED=true\n# old comment\n${TOKEN_ENV_KEY}=${OLD}\n`,
  )
  writeFileSync(join(root, '.env.example'), `APP_NAME=\n${TOKEN_ENV_KEY}=\n`)
  return root
}

async function cli(
  root: string,
  argv: readonly string[],
  services: { isTTY?: boolean; env?: Record<string, string> } = {},
): Promise<Ran> {
  let stdout = ''
  let stderr = ''
  const code = await runCli({
    argv,
    cwd: root,
    builtins: [...commands],
    streams: {
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    services: { isTTY: services.isTTY ?? false, env: services.env ?? {} },
    version: '0.5.0',
  })
  return { code, stdout, stderr }
}

const tokenIn = (root: string): string | undefined =>
  new RegExp(`^${TOKEN_ENV_KEY}=(.*)$`, 'm').exec(readFileSync(join(root, '.env'), 'utf8'))?.[1]

describe('node strut log-viewer:token', () => {
  it('writes a new 43-character token, prints only the key name, keeps .env.example empty', async () => {
    const root = project()
    const ran = await cli(root, ['log-viewer:token'])
    expect(ran.code).toBe(0)
    const fresh = tokenIn(root) ?? ''
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(fresh).not.toBe(OLD)
    const env = readFileSync(join(root, '.env'), 'utf8')
    expect(env.match(new RegExp(`^${TOKEN_ENV_KEY}=`, 'gm'))).toHaveLength(1)
    expect(env).toContain('APP_NAME=Shop')
    expect(env).toContain('LOG_VIEWER_ENABLED=true')
    expect(readFileSync(join(root, '.env.example'), 'utf8')).toMatch(/^LOG_VIEWER_TOKEN=$/m)
    const output = ran.stdout + ran.stderr
    expect(output).toContain('A new LOG_VIEWER_TOKEN was written to .env')
    expect(output).not.toContain(fresh)
    expect(output).not.toContain(OLD)
  })

  it('--json reports the key, never the value', async () => {
    const root = project()
    const ran = await cli(root, ['log-viewer:token', '--json'])
    expect(ran.code).toBe(0)
    expect(ran.stdout).toMatch(/"rotated": true/)
    expect(ran.stdout).not.toContain(tokenIn(root) ?? 'missing')
  })

  it.each([
    ['not a terminal', { isTTY: false }],
    ['CI set', { isTTY: true, env: { CI: 'true' } }],
  ])('--show is refused (%s) and nothing changes', async (_name, services) => {
    const root = project()
    const ran = await cli(root, ['log-viewer:token', '--show'], services)
    expect(ran.code).toBe(2)
    expect(tokenIn(root)).toBe(OLD)
    expect(ran.stdout + ran.stderr).toContain('only to an interactive terminal')
  })

  it('--show prints the new value once to an interactive terminal', async () => {
    const root = project()
    const ran = await cli(root, ['log-viewer:token', '--show'], { isTTY: true })
    expect(ran.code).toBe(0)
    const fresh = tokenIn(root) ?? 'missing'
    expect(ran.stdout.split(fresh)).toHaveLength(2)
  })

  it('warns when the shell environment also sets the key (it wins over .env)', async () => {
    const root = project()
    const ran = await cli(root, [COMMAND], { env: { [TOKEN_ENV_KEY]: OLD } })
    expect(ran.code).toBe(0)
    expect(ran.stdout + ran.stderr).toContain("also set in this shell's environment")
    expect(ran.stdout + ran.stderr).not.toContain(OLD)
  })

  it('adds the key when .env has none', async () => {
    const root = project()
    writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
    expect((await cli(root, ['log-viewer:token'])).code).toBe(0)
    expect(tokenIn(root)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })
})
