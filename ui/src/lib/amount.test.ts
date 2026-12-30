import { describe, expect, it } from 'vitest'

import { parseTokenAmount, waitUntil } from './amount'

describe('parseTokenAmount', () => {
  it('reads a typed amount exactly', () => {
    expect(parseTokenAmount('1', 16)).toBe(10n ** 16n)
    expect(parseTokenAmount('1.5', 18)).toBe(1_500_000_000_000_000_000n)
    expect(parseTokenAmount('.5', 16)).toBe(5n * 10n ** 15n)
    expect(parseTokenAmount('2.', 16)).toBe(2n * 10n ** 16n)
    expect(parseTokenAmount(' 0.0001 ', 16)).toBe(10n ** 12n)
    expect(parseTokenAmount('0', 16)).toBe(0n)
  })

  // The float route: Math.floor(0.29 * 1e8) is 28999999, one unit short.
  it('does not lose the last digit the way floating point did', () => {
    expect(parseTokenAmount('0.29', 16)).toBe(29n * 10n ** 14n)
    expect(parseTokenAmount('1.1', 18)).toBe(11n * 10n ** 17n)
    expect(parseTokenAmount('123456789.1234567890123456', 16)).toBe(1234567891234567890123456n)
  })

  it('keeps every decimal the token has, and refuses more', () => {
    expect(parseTokenAmount('0.0000000000000001', 16)).toBe(1n)
    expect(parseTokenAmount('0.00000000000000001', 16)).toBeNull()
  })

  it('refuses what is not a plain positive number', () => {
    for (const text of ['', ' ', '.', 'abc', '-1', '+1', '1e3', '0x10', '1,5', '1.2.3', '1 000', 'NaN']) {
      expect(parseTokenAmount(text, 16)).toBeNull()
    }
  })
})

describe('waitUntil', () => {
  const noSleep = async () => undefined

  it('returns true as soon as the value is accepted', async () => {
    let reads = 0
    const ok = await waitUntil(
      async () => ++reads,
      n => n >= 3,
      { intervalMs: 10, timeoutMs: 100, sleep: noSleep },
    )

    expect(ok).toBe(true)
    expect(reads).toBe(3)
  })

  it('gives up after the time limit', async () => {
    let reads = 0
    const ok = await waitUntil(
      async () => ++reads,
      () => false,
      { intervalMs: 10, timeoutMs: 30, sleep: noSleep },
    )

    expect(ok).toBe(false)
    expect(reads).toBe(4)
  })

  it('treats a failed read as not yet', async () => {
    let reads = 0
    const ok = await waitUntil(
      async () => {
        if (++reads < 3) throw new Error('node busy')

        return reads
      },
      () => true,
      { intervalMs: 10, timeoutMs: 100, sleep: noSleep },
    )

    expect(ok).toBe(true)
    expect(reads).toBe(3)
  })
})
