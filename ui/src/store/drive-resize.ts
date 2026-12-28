/**
 * A drive size change that's sent but not yet visible: Bee keeps showing the
 * old size until the chain confirms the change, a minute or two after the
 * Extend window closes (test3 feedback 2026-10-20). The drive card shows
 * "Extending to …" for that gap instead of the old size. In memory only — a
 * reload just shows Bee's size again.
 */
import { create } from 'zustand'

/** After this long the note goes away even if Bee never showed the new size. */
const GIVE_UP_MS = 15 * 60_000

export interface ResizeEntry {
  depth: number
  at: number
}

/** Time that's paid for but not yet shown: the days left as they were before. */
export interface TimeEntry {
  ttl: number
  at: number
}

interface DriveResizeState {
  growing: Record<string, ResizeEntry>
  addingTime: Record<string, TimeEntry>
  start: (batchId: string, depth: number) => void
  startTime: (batchId: string, ttl: number) => void
}

export const useDriveResize = create<DriveResizeState>(set => ({
  growing: {},
  addingTime: {},
  start: (batchId, depth) =>
    set(state => ({ growing: { ...state.growing, [batchId.toLowerCase()]: { depth, at: Date.now() } } })),
  startTime: (batchId, ttl) =>
    set(state => ({ addingTime: { ...state.addingTime, [batchId.toLowerCase()]: { ttl, at: Date.now() } } })),
}))

/** The depth the drive is growing to, or null once Bee shows it (or it's been too long). */
export function growingTo(entry: ResizeEntry | undefined, currentDepth: number, now = Date.now()): number | null {
  if (!entry || currentDepth >= entry.depth || now - entry.at > GIVE_UP_MS) return null

  return entry.depth
}

/** Time is paid for within seconds; after this long the old number is simply what Bee has. */
const TIME_GIVE_UP_MS = 3 * 60_000
/** Bee's "expires in" moves a little with the storage price; a real extension is far above this. */
const TIME_NOISE_SECONDS = 3600

/**
 * Paid-for time that Bee doesn't show yet: for some seconds after the Extend
 * window closes the drive still reads the old days left (hands-on round
 * 2026-12-28). True until Bee shows more time than before, or it's been too long.
 */
export function timeStillOld(entry: TimeEntry | undefined, currentTtl: number | null, now = Date.now()): boolean {
  if (!entry || currentTtl === null || now - entry.at > TIME_GIVE_UP_MS) return false

  return currentTtl <= entry.ttl + TIME_NOISE_SECONDS
}
