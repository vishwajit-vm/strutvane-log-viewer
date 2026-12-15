/**
 * The RFC-0026 building blocks on their own: bearer parsing, session cookies (signing, expiry,
 * tampering, tool separation, rotation; fuzzed), cookie reading and flags, the failure limiter,
 * the sign-in host and same-origin rules, and the `token` setting.
 */
import { randomBytes } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_AUTHORIZATION_LENGTH, readBearer } from '../src/token/bearer.ts'
import {
  DEFAULT_TOKEN_ENVIRONMENTS,
  MIN_TOKEN_LENGTH,
  readTokenConfig,
  resolveToken,
  tokenEnvironmentAllows,
} from '../src/token/config.ts'
import { clearSessionCookie, isHttps, readCookies, sessionCookie } from '../src/token/cookie.ts'
import { hostName, sameOrigin, signInHostAllowed } from '../src/token/host.ts'
import {
  FAILURE_WINDOW_MS,
  FailureLimiter,
  limiterKey,
  MAX_FAILURES,
  MAX_GLOBAL_FAILURES,
} from '../src/token/limiter.ts'
import { SESSION_TTL_MS, toolSession } from '../src/token/session.ts'

const TOKEN = randomBytes(32).toString('base64url')
const OTHER = randomBytes(32).toString('base64url')
const NOW = Date.UTC(2026, 11, 15, 10, 0, 0)

const withAuth = (value: string) =>
  new Request('http://localhost/', { headers: { authorization: value } })

describe('readBearer', () => {
  it('reads one Bearer scheme, case-insensitively', () => {
    expect(readBearer(withAuth(`Bearer ${TOKEN}`))).toBe(TOKEN)
    expect(readBearer(withAuth(`bearer   ${TOKEN}  `))).toBe(TOKEN)
    expect(readBearer(withAuth(`BEARER\t${TOKEN}`))).toBe(TOKEN)
  })

  it('treats other schemes and no header as no tool credential', () => {
    expect(readBearer(new Request('http://localhost/'))).toBeUndefined()
    expect(readBearer(withAuth(`Basic ${TOKEN}`))).toBeUndefined()
    expect(readBearer(withAuth(`Token ${TOKEN}`))).toBeUndefined()
  })

  it('an empty or oversized bearer is a presentation that never matches', () => {
    expect(readBearer(withAuth('Bearer'))).toBe('')
    expect(readBearer(withAuth(`Bearer ${'a'.repeat(MAX_AUTHORIZATION_LENGTH)}`))).toBe('')
  })

  it('never reads the URL', () => {
    expect(readBearer(new Request(`http://localhost/?token=${TOKEN}`))).toBeUndefined()
    expect(readBearer(new Request(`http://localhost/?access_token=${TOKEN}`))).toBeUndefined()
  })

  it('never throws on any header value', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2000 }), (value) => {
        const cleaned = value.replace(/[\r\n\0]/g, ' ')
        let request: Request
        try {
          request = withAuth(cleaned)
        } catch {
          return // not a valid header value at all: the runtime refuses it first
        }
        const result = readBearer(request)
        expect(result === undefined || typeof result === 'string').toBe(true)
      }),
    )
  })
})

describe('toolSession', () => {
  const sessions = toolSession('log-viewer', TOKEN)

  it('issues values that verify until they expire', () => {
    const value = sessions.issue(NOW)
    expect(value).toMatch(/^\d+\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/)
    expect(value).not.toContain(TOKEN)
    expect(sessions.verify(value, NOW)).toBe(true)
    expect(sessions.verify(value, NOW + SESSION_TTL_MS - 1)).toBe(true)
    expect(sessions.verify(value, NOW + SESSION_TTL_MS)).toBe(false)
  })

  it('every sign-in gets its own value and CSRF token', () => {
    const a = sessions.issue(NOW)
    const b = sessions.issue(NOW)
    expect(a).not.toBe(b)
    expect(sessions.csrf(a)).not.toBe(sessions.csrf(b))
    expect(sessions.csrf(a)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('rotation ends every session (the key is derived from the token)', () => {
    const value = sessions.issue(NOW)
    expect(toolSession('log-viewer', OTHER).verify(value, NOW)).toBe(false)
  })

  it("one tool's cookie never opens another tool, even with the same token", () => {
    const inspector = toolSession('inspector', TOKEN)
    expect(sessions.verify(inspector.issue(NOW), NOW)).toBe(false)
    expect(inspector.verify(sessions.issue(NOW), NOW)).toBe(false)
  })

  it('refuses tampered, extended and far-future values', () => {
    const value = sessions.issue(NOW)
    const [expires = '', nonce = '', mac = ''] = value.split('.')
    expect(sessions.verify(`${Number(expires) + 1000}.${nonce}.${mac}`, NOW)).toBe(false)
    expect(sessions.verify(`${expires}.${nonce.replace(/^./, 'A')}x.${mac}`, NOW)).toBe(false)
    expect(sessions.verify(`${expires}.${nonce}.${mac.slice(0, -1)}A`, NOW)).toBe(
      mac.endsWith('A') && sessions.verify(value, NOW),
    )
    // Even a correctly signed value may not claim a life longer than any cookie we issue.
    const future = sessions.issue(NOW + 10 * SESSION_TTL_MS)
    expect(sessions.verify(future, NOW)).toBe(false)
  })

  it('the parser refuses any input it did not issue, without throwing (fuzzed)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (value) => {
        expect(sessions.verify(value, NOW)).toBe(false)
      }),
    )
    fc.assert(
      fc.property(
        fc.stringMatching(/^\d{1,16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/),
        (value) => {
          expect(sessions.verify(value, NOW)).toBe(false)
        },
      ),
    )
  })
})

describe('cookies', () => {
  it('reads every same-named cookie (several paths), at most four', () => {
    expect(readCookies('a=1; sv=x; b=2; sv=y', 'sv')).toEqual(['x', 'y'])
    expect(readCookies('sv=1; sv=2; sv=3; sv=4; sv=5', 'sv')).toHaveLength(4)
    expect(readCookies(null, 'sv')).toEqual([])
    expect(readCookies('svx=1; xsv=2', 'sv')).toEqual([])
  })

  it('sets HttpOnly, SameSite=Strict, the tool path, 8 h, and Secure only on https', () => {
    const plain = sessionCookie('sv_log_viewer_session', 'v', '/_strutvane/logs', false)
    expect(plain).toBe(
      'sv_log_viewer_session=v; Path=/_strutvane/logs; Max-Age=28800; HttpOnly; SameSite=Strict',
    )
    expect(sessionCookie('n', 'v', '/p', true)).toMatch(/; Secure$/)
    expect(clearSessionCookie('n', '/p', false)).toBe(
      'n=; Path=/p; Max-Age=0; HttpOnly; SameSite=Strict',
    )
    expect(isHttps(new Request('https://shop.test/'))).toBe(true)
    expect(isHttps(new Request('http://shop.test/'))).toBe(false)
  })
})

describe('FailureLimiter', () => {
  it(`blocks after ${MAX_FAILURES} failures per address, for the rest of the minute`, () => {
    let now = NOW
    const limiter = new FailureLimiter({ now: () => now })
    for (let i = 0; i < MAX_FAILURES; i++) {
      expect(limiter.blocked('172.18.0.1')).toBeUndefined()
      limiter.fail('172.18.0.1')
    }
    expect(limiter.blocked('172.18.0.1')).toBe(60)
    expect(limiter.blocked('10.0.0.9')).toBeUndefined()
    now += FAILURE_WINDOW_MS / 2
    expect(limiter.blocked('172.18.0.1')).toBe(30)
    now += FAILURE_WINDOW_MS / 2
    expect(limiter.blocked('172.18.0.1')).toBeUndefined()
  })

  it('unknown addresses share one bucket', () => {
    const limiter = new FailureLimiter({ now: () => NOW, max: 2 })
    limiter.fail(undefined)
    limiter.fail('')
    expect(limiter.blocked(undefined)).toBeDefined()
    expect(limiter.blocked('127.0.0.1')).toBeUndefined()
  })

  it('a full table puts new addresses in the shared bucket (fail closed), and expired ones are swept', () => {
    let now = NOW
    const limiter = new FailureLimiter({ now: () => now, max: 2, maxKeys: 3 })
    for (const ip of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) limiter.fail(ip)
    limiter.fail('4.4.4.4')
    limiter.fail('5.5.5.5')
    expect(limiter.blocked('6.6.6.6')).toBeDefined()
    now += FAILURE_WINDOW_MS
    expect(limiter.blocked('6.6.6.6')).toBeUndefined()
    limiter.fail('7.7.7.7')
    expect(limiter.blocked('7.7.7.7')).toBeUndefined()
  })
})

describe('sign-in host and same-origin rules', () => {
  const at = (host: string | null, headers: Record<string, string> = {}) => {
    const all = new Headers(headers)
    if (host !== null) all.set('host', host)
    return new Request('http://0.0.0.0:3002/_strutvane/logs/login', {
      method: 'POST',
      headers: all,
    })
  }

  it.each([
    ['localhost:3002', true],
    ['LOCALHOST', true],
    ['127.0.0.1:3000', true],
    ['[::1]:3000', true],
    ['shop.test', true],
    ['172.18.0.2:3002', false],
    ['192.168.1.20:3002', false],
    ['localhost.evil.test', false],
    ['evil.test', false],
    ['user@localhost', false],
    [null, false],
  ])('offers the form for Host %s: %s', (host, expected) => {
    expect(signInHostAllowed(at(host), 'https://shop.test')).toBe(expected)
  })

  it('hostName refuses anything but a plain authority', () => {
    expect(hostName('a b')).toBeUndefined()
    expect(hostName('x'.repeat(300))).toBeUndefined()
    expect(hostName('localhost/x')).toBeUndefined()
    expect(hostName('Shop.Test.:80')).toBe('shop.test')
  })

  it('same origin: Origin matches the Host the browser used or APP_URL; Sec-Fetch-Site same-origin', () => {
    expect(sameOrigin(at('localhost:3002', { origin: 'http://localhost:3002' }), undefined)).toBe(
      true,
    )
    expect(sameOrigin(at('localhost:3002'), undefined)).toBe(true)
    expect(sameOrigin(at('x', { origin: 'https://shop.test' }), 'https://shop.test/')).toBe(true)
    expect(sameOrigin(at('localhost:3002', { origin: 'http://evil.test' }), undefined)).toBe(false)
    expect(sameOrigin(at('localhost:3002', { origin: 'null' }), undefined)).toBe(false)
    expect(sameOrigin(at('localhost:3002', { 'sec-fetch-site': 'cross-site' }), undefined)).toBe(
      false,
    )
    expect(sameOrigin(at('localhost:3002', { 'sec-fetch-site': 'same-site' }), undefined)).toBe(
      false,
    )
  })
})

describe('token setting', () => {
  const fail = (setting: string, expected: string): never => {
    throw new Error(`${setting}: ${expected}`)
  }

  it('reads environments and an optional value; refuses anything else', () => {
    expect(readTokenConfig(undefined, fail)).toEqual({ value: undefined, environments: undefined })
    expect(readTokenConfig('abc', fail)).toEqual({ value: 'abc', environments: undefined })
    expect(readTokenConfig({ environments: ['Local', 'staging', 'local'] }, fail)).toEqual({
      value: undefined,
      environments: ['local', 'staging'],
    })
    expect(() => readTokenConfig({ enviroments: ['local'] }, fail)).toThrow(/token.enviroments/)
    expect(() => readTokenConfig({ environments: [] }, fail)).toThrow(/token.environments/)
    expect(() => readTokenConfig({ environments: ['pro duction'] }, fail)).toThrow()
    expect(() => readTokenConfig({ value: 5 }, fail)).toThrow(/token.value/)
    expect(() => readTokenConfig([], fail)).toThrow(/token/)
  })

  it('resolves the value: config wins, equal-to-.env counts as .env, length checked', () => {
    expect(resolveToken(undefined, undefined)).toEqual({
      token: undefined,
      state: 'empty',
      source: 'env',
    })
    expect(resolveToken(undefined, ` ${TOKEN} `)).toEqual({
      token: TOKEN,
      state: 'ok',
      source: 'env',
    })
    expect(resolveToken(TOKEN, TOKEN).source).toBe('env')
    expect(resolveToken(TOKEN, OTHER)).toEqual({ token: TOKEN, state: 'ok', source: 'config' })
    expect(resolveToken('x'.repeat(MIN_TOKEN_LENGTH - 1), undefined).state).toBe('too_short')
  })

  it('environments default to local only', () => {
    expect(DEFAULT_TOKEN_ENVIRONMENTS).toEqual(['local'])
    expect(tokenEnvironmentAllows(['local'], ' LOCAL ')).toBe(true)
    expect(tokenEnvironmentAllows(['local'], 'staging')).toBe(false)
  })
})

describe('limiterKey and the global ceiling', () => {
  it('counts IPv6 per /64 and IPv4-mapped as IPv4', () => {
    expect(limiterKey('10.0.0.1')).toBe('10.0.0.1')
    expect(limiterKey('::ffff:10.0.0.1')).toBe('10.0.0.1')
    expect(limiterKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(limiterKey('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64')
    expect(limiterKey('::1')).toBe('0:0:0:0::/64')
    expect(limiterKey('fe80::1')).toBe('fe80:0:0:0::/64')
    for (const bad of [undefined, '', 'garbage', '1.2.3', 'x'.repeat(80), '1::2::3'])
      expect(limiterKey(bad), String(bad)).toBe('')
  })

  it('rotating addresses inside one /64 shares one bucket', () => {
    const limiter = new FailureLimiter({ now: () => NOW, max: 3 })
    for (let i = 1; i <= 3; i++) limiter.fail(`2001:db8:1:2::${i.toString(16)}`)
    expect(limiter.blocked('2001:db8:1:2::ffff')).toBeDefined()
    expect(limiter.blocked('2001:db8:1:3::1')).toBeUndefined()
  })

  it(`after ${MAX_GLOBAL_FAILURES} failures a window across all addresses, every new presentation waits`, () => {
    let now = NOW
    const limiter = new FailureLimiter({ now: () => now })
    for (let i = 0; i < MAX_GLOBAL_FAILURES; i++)
      limiter.fail(`10.0.${Math.floor(i / 250)}.${i % 250}`)
    expect(limiter.blocked('192.0.2.1')).toBe(60)
    now += FAILURE_WINDOW_MS
    expect(limiter.blocked('192.0.2.1')).toBeUndefined()
  })
})

describe('isHttps', () => {
  it('is true for an https request or an https APP_URL (behind a TLS proxy)', () => {
    expect(isHttps(new Request('https://shop.test/'))).toBe(true)
    expect(isHttps(new Request('http://0.0.0.0:3000/'), 'https://shop.test')).toBe(true)
    expect(isHttps(new Request('http://0.0.0.0:3000/'), 'http://localhost:3000')).toBe(false)
    expect(isHttps(new Request('http://0.0.0.0:3000/'), 'not a url')).toBe(false)
  })
})
