import { describe, expect, it } from 'vitest'

import {
  classicDriveStamps,
  findReclaimableDrive,
  isReserveBatch,
  pickMessagingStamp as pickWith,
  reclaimableIdSet,
  RETIRED_SYSTEM_STAMP_LABEL,
  SYSTEM_STAMP_LABEL,
} from './system-stamp'

/** The picker with the deletable-drive list loaded (empty unless given). */
const pickMessagingStamp = (stamps: Parameters<typeof pickWith>[0], ids: Set<string> = new Set()) =>
  pickWith(stamps, ids)

// #130: identity/messaging prefer the reserved system batch; drive batches
// are the graceful fallback (degraded), reclaimable batches never qualify.

const system = { batchID: 'aa'.repeat(32), usable: true, label: SYSTEM_STAMP_LABEL }
const drive = { batchID: 'bb'.repeat(32), usable: true, label: 'Photos' }
const reclaimable = { batchID: 'cc'.repeat(32), usable: true, label: 'Deletable' }

describe('pickMessagingStamp', () => {
  it('picks no drive while the deletable-drive list has not loaded — only the reserve', () => {
    expect(pickWith([drive], undefined)).toBeNull()
    expect(pickWith([reclaimable, drive], undefined)).toBeNull()
    expect(pickWith([drive, system], undefined)).toEqual({ batchID: system.batchID, degraded: false })
  })

  it('prefers the system batch and reports non-degraded', () => {
    expect(pickMessagingStamp([drive, system])).toEqual({ batchID: system.batchID, degraded: false })
  })

  it('falls back to a drive batch as degraded', () => {
    expect(pickMessagingStamp([drive])).toEqual({ batchID: drive.batchID, degraded: true })
  })

  it('never picks reclaimable or unusable batches', () => {
    const ids = new Set([reclaimable.batchID])

    expect(pickMessagingStamp([reclaimable], ids)).toBeNull()
    expect(pickMessagingStamp([{ ...system, usable: false }])).toBeNull()
    expect(pickMessagingStamp([reclaimable, drive], ids)).toEqual({ batchID: drive.batchID, degraded: true })
  })

  it('skips a full reserve (writes into it would fail) until it is replaced', () => {
    const full = { ...system, depth: 17, bucketDepth: 16, utilizationRatio: 1 }

    expect(pickMessagingStamp([full, drive])).toEqual({ batchID: drive.batchID, degraded: true })
    expect(pickMessagingStamp([{ ...full, utilizationRatio: 0.5 }, drive])).toEqual({
      batchID: system.batchID,
      degraded: false,
    })
    // Older nodes without utilizationRatio: depth 17 holds 2 per bucket.
    expect(pickMessagingStamp([{ ...system, depth: 17, bucketDepth: 16, utilization: 2 }, drive])).toEqual({
      batchID: drive.batchID,
      degraded: true,
    })
  })

  it('never uses a retired reserve, not even as the fallback', () => {
    const retired = { ...system, batchID: 'dd'.repeat(32), label: RETIRED_SYSTEM_STAMP_LABEL }

    expect(pickMessagingStamp([retired])).toBeNull()
    expect(pickMessagingStamp([retired, drive])).toEqual({ batchID: drive.batchID, degraded: true })
    expect(pickMessagingStamp([retired, system])).toEqual({ batchID: system.batchID, degraded: false })
    expect(isReserveBatch(retired)).toBe(true)
    expect(isReserveBatch(drive)).toBe(false)
  })

  it('handles empty input', () => {
    expect(pickMessagingStamp(undefined)).toBeNull()
    expect(pickMessagingStamp([])).toBeNull()
  })
})

describe('classicDriveStamps', () => {
  it('is empty until the deletable-drive list has loaded', () => {
    expect(classicDriveStamps([drive, reclaimable], undefined)).toEqual([])
    expect(classicDriveStamps([drive, reclaimable], reclaimableIdSet(undefined))).toEqual([])
  })

  it('leaves out deletable drives and reserves once it has', () => {
    const ids = reclaimableIdSet([{ batchId: reclaimable.batchID.toUpperCase() }])

    expect(classicDriveStamps([drive, reclaimable, system], ids)).toEqual([drive])
    expect(classicDriveStamps([drive], reclaimableIdSet([]))).toEqual([drive])
    expect(classicDriveStamps(undefined, reclaimableIdSet([]))).toEqual([])
  })
})

describe('findReclaimableDrive', () => {
  const live = { batchId: 'ab'.repeat(32), expired: false }
  const dead = { batchId: 'cd'.repeat(32), expired: true }

  // Opening an expired deletable drive must land on its own view; looked up
  // among the live ones only, it fell through to the normal drive view.
  it('finds an expired drive too, whatever the case of the id', () => {
    expect(findReclaimableDrive([live, dead], dead.batchId)).toBe(dead)
    expect(findReclaimableDrive([live, dead], live.batchId.toUpperCase())).toBe(live)
  })

  it('finds nothing for a normal drive, no id, or a list that has not loaded', () => {
    expect(findReclaimableDrive([live, dead], 'ef'.repeat(32))).toBeUndefined()
    expect(findReclaimableDrive([live, dead], null)).toBeUndefined()
    expect(findReclaimableDrive(undefined, live.batchId)).toBeUndefined()
  })
})
