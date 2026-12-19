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
/** After this long the transaction is taken as lost; the user buys again by hand. */
const GIVE_UP_MS = 60 * 60_000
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

/** Purchases this process is still waiting on: theirs is the request's own answer, not the watcher's. */
const open = new Set<string>()

/**
 * How a purchase that threw ended. `refused`: Bee said no before anything was
 * sent, or was never reached — nothing can be mined. `unknown`: it may still
 * go through (504, a server error, a connection lost mid-request).
 */
export function purchaseOutcome(error: unknown): 'refused' | 'unknown' {
  const status = (error as { status?: number } | null)?.status

  if (typeof status === 'number') return status >= 400 && status < 500 ? 'refused' : 'unknown'

  return String((error as { message?: string } | null)?.message ?? error).includes('ECONNREFUSED')
    ? 'refused'
    : 'unknown'
}

export type TrackedPurchase = Omit<PendingPurchase, 'id' | 'sentAt' | 'knownIds'> & {
  /** From listedBatchIds(), taken before sending. Null: Bee couldn't say, so the purchase can't be followed. */
  knownIds: string[] | null
}

/**
 * Sends a purchase with a note of it on disk for as long as its fate is open.
 * The note is removed when `send` resolves or Bee refuses; it stays when the
 * fate is unknown, and when this process dies before the answer.
 */
export async function trackPurchase<T>(
  purchase: TrackedPurchase,
  send: () => Promise<T>,
  now = Date.now(),
): Promise<T> {
  const { knownIds, ...rest } = purchase

  if (!knownIds) return send()
  const id = `${now}-${Math.random().toString(36).slice(2, 10)}`

  open.add(id)
  rememberPendingPurchase({ ...rest, knownIds, id, sentAt: now })
  try {
    const result = await send()

    forget(id)

    return result
  } catch (error) {
    if (purchaseOutcome(error) === 'refused') {
      forget(id)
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

function forget(id: string): void {
  save(load().filter(p => p.id !== id))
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

  for (const purchase of pending) {
    // Still being answered in this process: that answer names the drive.
    if (purchase.id && open.has(purchase.id)) continue
    const known = new Set(purchase.knownIds)
    const match = (stamps ?? []).find(
      s =>
        s.label === BEE_RECOVERED_LABEL &&
        s.depth === purchase.depth &&
        !known.has(s.batchID.toLowerCase()) &&
        !adopted.includes(s.batchID),
    )

    if (!match) {
      if (now - purchase.sentAt >= GIVE_UP_MS) {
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
