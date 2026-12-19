jest.mock('env-paths', () =>
  jest.fn().mockImplementation(() => ({
    data: 'test/data/pending-purchase-spec',
    config: 'test/data/pending-purchase-spec',
    cache: 'test/data/pending-purchase-spec',
    log: 'test/data/pending-purchase-spec',
    temp: 'test/data/pending-purchase-spec',
  })),
)

import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'

import {
  adoptPendingPurchases,
  isReceiptTimeout,
  purchaseOutcome,
  rememberPendingPurchase,
  trackPurchase,
  type PendingBeeFetch,
} from '../src/pending-purchase'
import { isReclaimableBatch } from '../src/reclaimable-registry'

// A drive purchase Bee stops waiting for (504) is mined later and listed as
// "recovered": it must get its name and records, and never be bought twice.

const DIR = 'test/data/pending-purchase-spec'
const OLD = 'a'.repeat(64)
const NEW = 'b'.repeat(64)

function fakeBee(stamps: Record<string, unknown>[]) {
  const labels: Record<string, string> = {}
  const fetch: PendingBeeFetch = async (path, init) => {
    if (init?.method === 'PATCH') {
      labels[path.slice('/stamps/'.length)] = (JSON.parse(String(init.body)) as { label: string }).label

      return new Response('{}', { status: 200 })
    }

    // Bee has read the chain up to now, unless a test says otherwise.
    if (path === '/chainstate') return new Response(JSON.stringify({ chainTip: 100, block: 100 }), { status: 200 })

    return new Response(JSON.stringify({ stamps }), { status: 200 })
  }

  return { fetch, labels }
}

function purchases(): { batchId: string; label?: string }[] {
  return existsSync(`${DIR}/purchases.json`) ? JSON.parse(readFileSync(`${DIR}/purchases.json`, 'utf-8')) : []
}

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(DIR, { recursive: true })
})
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

test('only a 504 is "still being confirmed"', () => {
  expect(isReceiptTimeout({ status: 504 })).toBe(true)
  expect(isReceiptTimeout({ status: 500 })).toBe(false)
  expect(isReceiptTimeout(new Error('x'))).toBe(false)
})

test('nothing happens until the batch is listed; then it gets its name and its record', async () => {
  rememberPendingPurchase({ sentAt: Date.now(), knownIds: [OLD], depth: 22, label: 'Photos', amountPlur: '123' })
  const before = fakeBee([{ batchID: OLD, depth: 22, label: 'recovered' }])

  expect(await adoptPendingPurchases(before.fetch)).toEqual([])
  expect(before.labels).toEqual({})

  const after = fakeBee([
    { batchID: OLD, depth: 22, label: 'recovered' },
    { batchID: NEW, depth: 22, label: 'recovered' },
  ])

  expect(await adoptPendingPurchases(after.fetch)).toEqual([NEW])
  expect(after.labels).toEqual({ [NEW]: 'Photos' })
  expect(purchases()).toMatchObject([{ batchId: NEW, label: 'Photos', amountPlur: '123' }])
  // Done: a second pass finds nothing to do.
  expect(await adoptPendingPurchases(after.fetch)).toEqual([])
})

test('a batch of another size or with a name of its own is not taken', async () => {
  rememberPendingPurchase({ sentAt: Date.now(), knownIds: [], depth: 22, label: 'Photos', amountPlur: '1' })
  const bee = fakeBee([
    { batchID: OLD, depth: 23, label: 'recovered' },
    { batchID: NEW, depth: 22, label: 'Music' },
  ])

  expect(await adoptPendingPurchases(bee.fetch)).toEqual([])
})

test('a deletable drive is registered when it is taken over', async () => {
  rememberPendingPurchase({
    sentAt: Date.now(),
    knownIds: [],
    depth: 22,
    label: 'Scratch',
    amountPlur: '1',
    reclaimable: { encrypted: false },
  })
  const bee = fakeBee([{ batchID: NEW, depth: 22, label: 'recovered' }])

  expect(await adoptPendingPurchases(bee.fetch)).toEqual([NEW])
  expect(isReclaimableBatch(NEW)).toBe(true)
})

test('two purchases of the same size each get their own batch', async () => {
  rememberPendingPurchase({ sentAt: Date.now(), knownIds: [], depth: 22, label: 'One', amountPlur: '1' })
  rememberPendingPurchase({ sentAt: Date.now(), knownIds: [], depth: 22, label: 'Two', amountPlur: '1' })
  const bee = fakeBee([
    { batchID: OLD, depth: 22, label: 'recovered' },
    { batchID: NEW, depth: 22, label: 'recovered' },
  ])

  expect((await adoptPendingPurchases(bee.fetch)).sort()).toEqual([OLD, NEW])
  expect(Object.values(bee.labels).sort()).toEqual(['One', 'Two'])
})

test('after an hour the purchase is given up, once Bee has read the chain up to now', async () => {
  rememberPendingPurchase({ sentAt: Date.now() - 61 * 60_000, knownIds: [], depth: 22, amountPlur: '1' })
  const bee = fakeBee([])

  await adoptPendingPurchases(bee.fetch)
  expect(JSON.parse(readFileSync(`${DIR}/pending-purchases.json`, 'utf-8'))).toEqual([])
})

// ── Written down BEFORE sending (2.8.5 test, 2026-12-19: Bee was stopped in the
// middle of buying a deletable drive; it came back as "recovered", not deletable).

function pendingOnDisk(): unknown[] {
  return existsSync(`${DIR}/pending-purchases.json`)
    ? JSON.parse(readFileSync(`${DIR}/pending-purchases.json`, 'utf-8'))
    : []
}

const PURCHASE = { knownIds: [OLD], depth: 22, label: 'Photos', amountPlur: '123' }

/** What bee-js throws when a request gets no answer: a BeeResponseError without a status. */
function cutOff(message: string): Error {
  return Object.assign(new Error(message), { name: 'BeeResponseError' })
}

test('what Bee refuses can not be mined; anything else may be', () => {
  expect(purchaseOutcome({ status: 400 })).toBe('refused')
  expect(purchaseOutcome({ status: 402 })).toBe('refused')
  expect(purchaseOutcome(cutOff('fetch failed: connect ECONNREFUSED 127.0.0.1:1633'))).toBe('refused')
  // bee-js turning down the arguments: no request was made.
  expect(purchaseOutcome(new Error('amount must be positive'))).toBe('refused')
  expect(purchaseOutcome({ status: 504 })).toBe('unknown')
  expect(purchaseOutcome({ status: 500 })).toBe('unknown')
  expect(purchaseOutcome(cutOff('fetch failed: other side closed'))).toBe('unknown')
})

test('the purchase is on disk while it is being sent, and gone once Bee answers', async () => {
  let during: unknown[] = []
  const result = await trackPurchase(PURCHASE, async () => {
    during = pendingOnDisk()

    return NEW
  })

  expect(during).toHaveLength(1)
  expect(result).toBe(NEW)
  expect(pendingOnDisk()).toHaveLength(0)
})

test('a refused purchase leaves nothing behind', async () => {
  await expect(trackPurchase(PURCHASE, async () => Promise.reject({ status: 400 }))).rejects.toEqual({ status: 400 })
  expect(pendingOnDisk()).toHaveLength(0)
})

test('a purchase cut off before Bee answers is taken over when it is mined — as a deletable drive', async () => {
  await expect(
    trackPurchase({ ...PURCHASE, label: 'Trips', reclaimable: { encrypted: false } }, async () =>
      Promise.reject(cutOff('fetch failed: other side closed')),
    ),
  ).rejects.toThrow('other side closed')
  expect(pendingOnDisk()).toHaveLength(1)

  const bee = fakeBee([
    { batchID: OLD, depth: 22, label: 'Old' },
    { batchID: NEW, depth: 22, label: 'recovered' },
  ])

  expect(await adoptPendingPurchases(bee.fetch)).toEqual([NEW])
  expect(bee.labels[NEW]).toBe('Trips')
  expect(isReclaimableBatch(NEW)).toBe(true)
  expect(pendingOnDisk()).toHaveLength(0)
})

test('a purchase still waiting for its own answer is not taken over by the watcher', async () => {
  const bee = fakeBee([{ batchID: NEW, depth: 22, label: 'recovered' }])
  let adoptedMeanwhile: string[] = ['unset']

  await trackPurchase(PURCHASE, async () => {
    adoptedMeanwhile = await adoptPendingPurchases(bee.fetch)

    return NEW
  })

  expect(adoptedMeanwhile).toEqual([])
  expect(bee.labels[NEW]).toBeUndefined()
  expect(purchases()).toHaveLength(0)
})

test('a purchase noted while the watcher is asking Bee is not lost', async () => {
  rememberPendingPurchase({ sentAt: Date.now(), knownIds: [OLD], depth: 22, label: 'First', amountPlur: '1' })
  const bee = fakeBee([{ batchID: NEW, depth: 22, label: 'recovered' }])
  const slow: PendingBeeFetch = async (path, init) => {
    if (!init?.method) {
      rememberPendingPurchase({ sentAt: Date.now(), knownIds: [OLD, NEW], depth: 20, label: 'Second', amountPlur: '2' })
    }

    return bee.fetch(path, init)
  }

  expect(await adoptPendingPurchases(slow)).toEqual([NEW])
  expect(pendingOnDisk()).toEqual([expect.objectContaining({ label: 'Second' })])
})

test('when Bee can not list its batches the purchase is sent without a note', async () => {
  expect(await trackPurchase({ ...PURCHASE, knownIds: null }, async () => NEW)).toBe(NEW)
  expect(pendingOnDisk()).toHaveLength(0)
})

test('a note is not given up while Bee is still catching up with the chain', async () => {
  // Sent two hours ago; the computer slept. Bee starts, lists nothing new yet.
  rememberPendingPurchase({
    sentAt: Date.now() - 2 * 60 * 60_000,
    knownIds: [OLD],
    depth: 22,
    label: 'Photos',
    amountPlur: '1',
  })
  const stamps: Record<string, unknown>[] = [{ batchID: OLD, depth: 22, label: 'Old' }]
  let chain = { chainTip: 1000, block: 200 }
  const bee = fakeBee(stamps)
  const fetch: PendingBeeFetch = async (path, init) =>
    path === '/chainstate' ? new Response(JSON.stringify(chain), { status: 200 }) : bee.fetch(path, init)

  expect(await adoptPendingPurchases(fetch)).toEqual([])
  expect(pendingOnDisk()).toHaveLength(1)

  // Caught up, and the batch is there.
  chain = { chainTip: 1000, block: 999 }
  stamps.push({ batchID: NEW, depth: 22, label: 'recovered' })
  expect(await adoptPendingPurchases(fetch)).toEqual([NEW])
  expect(bee.labels[NEW]).toBe('Photos')
})

test('an old note never takes the batch of a later purchase that was answered', async () => {
  // An earlier purchase of unknown fate that in fact never went out.
  rememberPendingPurchase({ sentAt: Date.now() - 60_000, knownIds: [OLD], depth: 22, label: 'Lost', amountPlur: '1' })
  await trackPurchase({ ...PURCHASE, label: 'Second' }, async () => NEW)

  // Bee lists the answered purchase's batch; were it ever labelled "recovered", the old note must still pass.
  const bee = fakeBee([{ batchID: NEW, depth: 22, label: 'recovered' }])

  expect(await adoptPendingPurchases(bee.fetch)).toEqual([])
  expect(bee.labels[NEW]).toBeUndefined()
})

test('of two notes that could claim one batch, the newer gets it', async () => {
  rememberPendingPurchase({ sentAt: Date.now() - 120_000, knownIds: [OLD], depth: 22, label: 'Older', amountPlur: '1' })
  rememberPendingPurchase({ sentAt: Date.now() - 60_000, knownIds: [OLD], depth: 22, label: 'Newer', amountPlur: '1' })
  const bee = fakeBee([{ batchID: NEW, depth: 22, label: 'recovered' }])

  expect(await adoptPendingPurchases(bee.fetch)).toEqual([NEW])
  expect(bee.labels[NEW]).toBe('Newer')
})
