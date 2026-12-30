import { describe, expect, it } from 'vitest'

import { growingTo, timeStillOld } from './drive-resize'

describe('growingTo', () => {
  const entry = { depth: 20, at: 1_000_000 }

  it('nothing pending: no note', () => {
    expect(growingTo(undefined, 19, entry.at)).toBeNull()
  })

  it('Bee still shows the old size: growing', () => {
    expect(growingTo(entry, 19, entry.at + 60_000)).toBe(20)
  })

  it('Bee shows the new size: done', () => {
    expect(growingTo(entry, 20, entry.at + 60_000)).toBeNull()
  })

  it('gives up after 15 minutes', () => {
    expect(growingTo(entry, 19, entry.at + 15 * 60_000 + 1)).toBeNull()
  })
})

describe('timeStillOld', () => {
  const entry = { ttl: 30 * 86400, at: 1_000_000 }

  it('nothing pending: no note', () => {
    expect(timeStillOld(undefined, 30 * 86400, entry.at)).toBe(false)
  })

  it('Bee still shows the old days: pending', () => {
    expect(timeStillOld(entry, 30 * 86400 - 20, entry.at + 20_000)).toBe(true)
  })

  it('a small move with the price is not the extension', () => {
    expect(timeStillOld(entry, 30 * 86400 + 600, entry.at + 20_000)).toBe(true)
  })

  it('Bee shows the added time: done', () => {
    expect(timeStillOld(entry, 60 * 86400, entry.at + 20_000)).toBe(false)
  })

  it('gives up after 3 minutes', () => {
    expect(timeStillOld(entry, 30 * 86400, entry.at + 3 * 60_000 + 1)).toBe(false)
  })

  it('no reading of the days left: no note', () => {
    expect(timeStillOld(entry, null, entry.at + 1000)).toBe(false)
  })
})
