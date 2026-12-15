/**
 * RFC-0026 §3: the token comparison is constant time. Proven structurally, which is stable on a
 * loaded machine where wall-clock timing tests are not: every comparison, whatever the lengths and
 * wherever the first difference is, goes through exactly one `timingSafeEqual` over two 32-byte
 * SHA-256 digests. There is no early return on a length mismatch or a first-byte mismatch.
 */
import * as crypto from 'node:crypto'
import fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls: [number, number][] = []

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      calls.push([a.byteLength, b.byteLength])
      return actual.timingSafeEqual(a, b)
    },
  }
})

const { compareSecret } = await import('../src/token/compare.ts')

const TOKEN = crypto.randomBytes(32).toString('base64url')

beforeEach(() => {
  calls.length = 0
})

describe('compareSecret (constant time)', () => {
  it('matches only the exact value', () => {
    expect(compareSecret(TOKEN, TOKEN)).toBe(true)
    expect(compareSecret(`${TOKEN}x`, TOKEN)).toBe(false)
    expect(compareSecret(TOKEN.slice(1), TOKEN)).toBe(false)
    expect(compareSecret('', TOKEN)).toBe(false)
    expect(compareSecret(TOKEN.toUpperCase(), TOKEN)).toBe(TOKEN === TOKEN.toUpperCase())
  })

  it.each([
    ['missing', ''],
    ['short', 'abc'],
    ['first character wrong', `${TOKEN[0] === 'a' ? 'b' : 'a'}${TOKEN.slice(1)}`],
    ['last character wrong', `${TOKEN.slice(0, -1)}${TOKEN.endsWith('a') ? 'b' : 'a'}`],
    ['much longer', TOKEN.repeat(20)],
  ])('%s: one timingSafeEqual over two 32-byte digests, no early exit', (_name, given) => {
    expect(compareSecret(given, TOKEN)).toBe(false)
    expect(calls).toEqual([[32, 32]])
  })

  it('always compares exactly once, for any pair of strings', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), fc.string({ maxLength: 200 }), (a, b) => {
        calls.length = 0
        expect(compareSecret(a, b)).toBe(a === b)
        expect(calls).toEqual([[32, 32]])
      }),
    )
  })
})
