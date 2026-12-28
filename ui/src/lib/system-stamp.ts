/**
 * System stamp helpers (#130) — the reserved network space for identity &
 * messages, bought server-side and labeled `nook-system`.
 *
 * UI rules: hidden from the Drive list; identity/messaging writes prefer it
 * over drive batches (the old first-usable-batch hijack becomes the graceful
 * fallback); Settings shows it as "Identity & messages".
 */

export const SYSTEM_STAMP_LABEL = 'nook-system'

/** A replaced reserve: hidden, never used, runs out on its own (src/system-stamp.ts). */
export const RETIRED_SYSTEM_STAMP_LABEL = 'nook-system-retired'

/** The reserve is bought and extended by this many months (the server enforces it). */
export const SYSTEM_STAMP_MONTHS = 1

interface StampLike {
  batchID: string
  usable: boolean
  label?: string
  depth?: number
  bucketDepth?: number
  utilization?: number
  utilizationRatio?: number
}

/**
 * A full reserve refuses every write that lands in its full bucket — and for
 * feeds/mailbox Bee only answers a generic 400 — so treat it like a missing
 * one until the server replaces it (src/system-stamp.ts).
 */
function isFull(stamp: StampLike): boolean {
  if (typeof stamp.utilizationRatio === 'number') return stamp.utilizationRatio >= 1

  if (typeof stamp.depth !== 'number' || typeof stamp.utilization !== 'number') return false

  return stamp.utilization >= 2 ** (stamp.depth - (stamp.bucketDepth ?? 16))
}

/** The reserve in use — the one Settings shows and messages prefer. */
export function isSystemStamp(stamp: { label?: string }): boolean {
  return stamp.label === SYSTEM_STAMP_LABEL
}

/** Any reserve, in use or retired — never a drive, never a fallback. */
export function isReserveBatch(stamp: { label?: string }): boolean {
  return stamp.label === SYSTEM_STAMP_LABEL || stamp.label === RETIRED_SYSTEM_STAMP_LABEL
}

/** The ids of the deletable drives, or `undefined` while their list has not loaded. */
export function reclaimableIdSet(drives: { batchId: string }[] | undefined): Set<string> | undefined {
  return drives ? new Set(drives.map(d => d.batchId.toLowerCase())) : undefined
}

/**
 * The deletable drive with this id, expired ones included. An expired drive is
 * still a deletable drive: opened, it shows its own (read-only) view, never
 * the normal drive view.
 */
export function findReclaimableDrive<T extends { batchId: string }>(
  drives: T[] | undefined,
  id: string | null | undefined,
): T | undefined {
  if (!drives || !id) return undefined
  const wanted = id.toLowerCase()

  return drives.find(d => d.batchId.toLowerCase() === wanted)
}

/**
 * The stamps shown and used as normal drives. Deletable drives are on the
 * node's stamp list too, and until their list has loaded they can't be told
 * apart — a normal upload or "Add space" on one damages it. So: none until then.
 */
export function classicDriveStamps<S extends { batchID: string; label?: string }>(
  stamps: S[] | undefined,
  reclaimableIds: Set<string> | undefined,
): S[] {
  if (!reclaimableIds) return []

  return (stamps ?? []).filter(s => !reclaimableIds.has(s.batchID.toLowerCase()) && !isReserveBatch(s))
}

export interface MessagingStampPick {
  batchID: string
  /** True when falling back to a drive batch — the reserved space is missing/unusable. */
  degraded: boolean
}

/**
 * The batch identity publishing and message sends should use.
 * Chain: system batch (unless full) → any usable non-reclaimable batch (degraded) → null.
 * Reclaimable batches must be excluded — their slots are ledger-managed and
 * Bee-stamped writes to them are refused (poison guards, #99).
 *
 * `reclaimableIds` is `undefined` while the list of deletable drives has not
 * loaded: "not known yet" is not "there are none", so no drive is picked as a
 * fallback until it has (the reserve itself is never a deletable drive).
 */
export function pickMessagingStamp(
  stamps: StampLike[] | undefined,
  reclaimableIds: Set<string> | undefined,
): MessagingStampPick | null {
  const usable = (stamps ?? []).filter(s => s.usable)
  const system = usable.find(s => isSystemStamp(s) && !isFull(s))

  if (system) return { batchID: system.batchID, degraded: false }

  if (!reclaimableIds) return null
  const fallback = usable.find(s => !isReserveBatch(s) && !reclaimableIds.has(s.batchID.toLowerCase()))

  return fallback ? { batchID: fallback.batchID, degraded: true } : null
}
