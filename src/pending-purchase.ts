import { existsSync, readFileSync, writeFileSync } from 'fs'

import { readConfigYaml } from './config'
import { setActState } from './drive-data'
import { setAutoExtendSetting } from './extend-monitor'
import { logger } from './logger'
import { getPath } from './path'
import { recordPurchase } from './purchases'
import { registerReclaimableBatch } from './reclaimable-registry'

/**
 * Drive purchases whose answer never came.
 *
 * A purchase is a chain transaction: once sent it can't be taken back, and it
 * is mined whether or not anyone is still waiting for the answer. Two ways the
 * answer goes missing:
 *  - since Bee 2.8.4 a purchase not mined within 120 s answers 504
 *    (pkg/postage/postagecontract, pkg/api/transaction.go);
 *  - the request is cut off: Bee or Nook stopped, a crash, the computer slept
 *    (found in the 2.8.5 test, 2026-12-19: Bee stopped mid-purchase).
 * Either way Bee later learns of the batch from the chain and lists it under
 * its own label, `recovered` (pkg/postage/service.go HandleCreate) — without
 * the drive's name, and for a deletable drive without Nook's registration.
 *
 * So every purchase is written down here BEFORE it is sent, together with
 * every batch listed at that moment, and crossed out when Bee answers that it
 * went through or that it was refused. What is left is a purchase of unknown
 * fate: a batch that shows up later, was not listed then, has that label and
 * the same size is that purchase. It gets its name, its Activity entry and,
 * for a deletable drive, its registration. Money never moves here.
 */

const STATE_FILE = 'pending-purchases.json'
const CHECK_INTERVAL_MS = 5_000
/**
 * After this long the transaction is taken as lost — but only once Bee has
 * read the chain up to now (the computer may have slept, Bee may have been
 * off): until then a missing batch says nothing.
 */
const GIVE_UP_MS = 60 * 60_000
/** Same trust limit as the reserve (system-stamp.ts TRUSTED_CHAIN_LAG_BLOCKS). */
const CHAIN_LAG_BLOCKS = 120
/** The label Bee gives a batch it learns about from the chain. */
export const BEE_RECOVERED_LABEL = 'recovered'

export interface PendingPurchase {
  /** Set by trackPurchase; lets the entry be crossed out when the answer comes. */
  id?: string
  sentAt: number
  /** Every batch Bee listed before the purchase was sent. */
  knownIds: string[]
  depth: number
  label?: string
  amountPlur: string
  /** Set for a deletable drive. */
  reclaimable?: { encrypted: boolean }
  /**
   * What the dashboard does once a purchase answers, and can't after a 504:
   * mark the drive encrypted, switch on auto-extend.
   */
  encrypted?: boolean
  autoExtendMonths?: number
}

interface ListedBatch {
  batchID: string
  depth?: number
  label?: string
}

export type PendingBeeFetch = (path: string, init?: RequestInit) => Promise<Response>

const realBeeFetch: PendingBeeFetch = async (path, init) => {
  const password = readConfigYaml().password as string | undefined

  return fetch(`http://127.0.0.1:1633${path}`, {
    ...init,
    headers: { ...(password ? { Authorization: `Bearer ${password}` } : {}), ...init?.headers },
    signal: AbortSignal.timeout(15_000),
  })
}

function load(): PendingPurchase[] {
  try {
    if (!existsSync(getPath(STATE_FILE))) return []
    const parsed: unknown = JSON.parse(readFileSync(getPath(STATE_FILE), 'utf-8'))

    return Array.isArray(parsed) ? (parsed as PendingPurchase[]) : []
  } catch {
    return []
  }
}

function save(pending: PendingPurchase[]): void {
  try {
    writeFileSync(getPath(STATE_FILE), JSON.stringify(pending, null, 2))
  } catch (error) {
    logger.error(`pending-purchase: could not save: ${error}`)
  }
}

/** Bee's answer to a purchase it stopped waiting for (through bee-js: the error carries the status). */
export function isReceiptTimeout(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 504
}

/** The batches Bee lists now — taken BEFORE a purchase is sent. Null when Bee can't say. */
export async function listedBatchIds(beeFetch: PendingBeeFetch = realBeeFetch): Promise<string[] | null> {
  try {
    const res = await beeFetch('/stamps')

    if (!res.ok) return null
    const { stamps } = (await res.json()) as { stamps?: ListedBatch[] }

    return (stamps ?? []).map(s => s.batchID.toLowerCase())
  } catch {
    return null
  }
}

export function rememberPendingPurchase(purchase: PendingPurchase): void {
  save([...load(), purchase])
}

/**
 * Purchases this process is still waiting on, with their size. Theirs is the
 * request's own answer: until it comes the watcher takes over nothing of that
 * size, so it can't hand the batch of a purchase in progress to an older note.
 */
const open = new Map<string, number>()

/**
 * How a purchase that threw ended. `unknown`: the payment may have been sent
 * and may still go through — Bee stopped waiting (504), failed after it had
 * started (5xx: pkg/api/postage.go answers 500 for every error it has no name
 * for, a lost RPC connection after the broadcast among them), or the request
 * was cut off with no answer. `refused`: nothing was sent — Bee said no (4xx:
 * out of funds, invalid depth), was not reachable, or bee-js rejected the
 * arguments before making a request.
 */
export function purchaseOutcome(error: unknown): 'refused' | 'unknown' {
  const { status, name, message } = (error ?? {}) as { status?: number; name?: string; message?: string }

  if (typeof status === 'number') return status >= 500 ? 'unknown' : 'refused'

  // bee-js wraps a failed request (no answer) in a status-less BeeResponseError.
  if (name !== 'BeeResponseError') return 'refused'

  return String(message).includes('ECONNREFUSED') ? 'refused' : 'unknown'
}

export type TrackedPurchase = Omit<PendingPurchase, 'id' | 'sentAt' | 'knownIds'> & {
  /** From listedBatchIds(), taken before sending. Null: Bee couldn't say, so the purchase can't be followed. */
  knownIds: string[] | null
}

/**
 * Sends a purchase with a note of it on disk for as long as its fate is open.
 * `send` resolves with the new batch's id. The note is removed when it does,
 * or when Bee refuses; it stays when the fate is unknown, and when this
 * process dies before the answer.
 */
export async function trackPurchase<T extends { toString(): string }>(
  purchase: TrackedPurchase,
  send: () => Promise<T>,
  now = Date.now(),
): Promise<T> {
  const { knownIds, ...rest } = purchase

  if (!knownIds) return send()
  const id = `${now}-${Math.random().toString(36).slice(2, 10)}`

  open.set(id, purchase.depth)
  rememberPendingPurchase({ ...rest, knownIds, id, sentAt: now })
  try {
    const result = await send()

    settle(id, result.toString().toLowerCase())

    return result
  } catch (error) {
    if (purchaseOutcome(error) === 'refused') {
      settle(id)
    } else {
      logger.info(`pending-purchase: no clear answer for a depth-${purchase.depth} purchase — watching for it`)
    }
    throw error
  } finally {
    open.delete(id)
  }
}

function entryKey(p: PendingPurchase): string {
  return p.id ?? `at-${p.sentAt}-${p.depth}-${p.label ?? ''}`
}

/**
 * Crosses out an answered purchase. Its batch, when there is one, is added to
 * what every other note already knows: an older note of unknown fate must
 * never take this batch for its own.
 */
function settle(id: string, batchId?: string): void {
  save(
    load()
      .filter(p => p.id !== id)
      .map(p => (batchId && !p.knownIds.includes(batchId) ? { ...p, knownIds: [...p.knownIds, batchId] } : p)),
  )
}

/** True when Bee has read the chain up to now: what it doesn't list then isn't there. */
async function chainIsCurrent(beeFetch: PendingBeeFetch): Promise<boolean> {
  try {
    const res = await beeFetch('/chainstate')

    if (!res.ok) return false
    const { chainTip, block } = (await res.json()) as { chainTip?: number; block?: number }

    return typeof chainTip === 'number' && typeof block === 'number' && chainTip - block < CHAIN_LAG_BLOCKS
  } catch {
    return false
  }
}

/**
 * One pass: gives every purchase that has been mined since its name and
 * records. Returns the batches taken over.
 */
export async function adoptPendingPurchases(
  beeFetch: PendingBeeFetch = realBeeFetch,
  now = Date.now(),
): Promise<string[]> {
  const pending = load()

  if (pending.length === 0) return []
  const res = await beeFetch('/stamps')

  if (!res.ok) return []
  const { stamps } = (await res.json()) as { stamps?: ListedBatch[] }
  const adopted: string[] = []
  const done: PendingPurchase[] = []

  const openDepths = new Set(open.values())
  let chainCurrent: boolean | undefined

  // Newest first: of two notes that could claim one batch, the older is the
  // likelier to be a purchase that never went out.
  for (const purchase of [...pending].sort((a, b) => b.sentAt - a.sentAt)) {
    // A purchase of this size is being answered right now: that answer names its drive.
    if (openDepths.has(purchase.depth)) continue
    const known = new Set(purchase.knownIds)
    const match = (stamps ?? []).find(
      s =>
        s.label === BEE_RECOVERED_LABEL &&
        s.depth === purchase.depth &&
        !known.has(s.batchID.toLowerCase()) &&
        !adopted.includes(s.batchID),
    )

    if (!match) {
      if (now - purchase.sentAt >= GIVE_UP_MS && (chainCurrent ??= await chainIsCurrent(beeFetch))) {
        done.push(purchase)
        logger.info(`pending-purchase: gave up on a depth-${purchase.depth} purchase after an hour`)
      }
      continue
    }
    done.push(purchase)

    // A deletable drive is registered first: until then Bee would stamp into it.
    if (purchase.reclaimable) {
      registerReclaimableBatch({
        batchId: match.batchID,
        depth: purchase.depth,
        encrypted: purchase.reclaimable.encrypted,
        label: purchase.label,
        createdAt: new Date(purchase.sentAt).toISOString(),
      })
    }

    if (purchase.label) {
      const renamed = await beeFetch(`/stamps/${match.batchID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: purchase.label }),
      }).catch((): null => null)

      if (!renamed?.ok) {
        logger.error(`pending-purchase: naming ${match.batchID.slice(0, 8)} failed — it keeps Bee's label`)
      }
    }

    if (purchase.encrypted && !purchase.reclaimable) setActState(match.batchID.toLowerCase(), { encrypted: true })

    if (purchase.autoExtendMonths) setAutoExtendSetting(match.batchID, true, purchase.autoExtendMonths)
    recordPurchase({ kind: 'create', batchId: match.batchID, label: purchase.label, amountPlur: purchase.amountPlur })
    adopted.push(match.batchID)
    logger.info(`pending-purchase: ${match.batchID.slice(0, 8)} was mined after all — taken over`)
  }

  // Only what this pass settled is removed: a purchase noted or crossed out
  // while Bee was being asked keeps its state.
  if (done.length > 0) {
    const settled = new Set(done.map(entryKey))

    save(load().filter(p => !settled.has(entryKey(p))))
  }

  return adopted
}

let running = false

export function startPendingPurchaseWatcher(): void {
  setInterval(async () => {
    if (running) return
    running = true
    try {
      await adoptPendingPurchases()
    } catch (error) {
      logger.info(`pending-purchase: check failed (${error}) — will retry`)
    } finally {
      running = false
    }
  }, CHECK_INTERVAL_MS).unref()
}
