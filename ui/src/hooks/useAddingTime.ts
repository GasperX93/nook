import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { timeStillOld, useDriveResize } from '../store/drive-resize'

/**
 * True while time that was just paid for is not yet in the drive's days left.
 * Asks for fresh numbers every few seconds until it is (the normal refresh
 * is every 30 s), and stops by itself after a few minutes.
 */
export function useAddingTime(batchId: string, ttlSeconds: number | null): boolean {
  const entry = useDriveResize(state => state.addingTime[batchId.toLowerCase()])
  const queryClient = useQueryClient()
  const [, setTick] = useState(0)
  const pending = timeStillOld(entry, ttlSeconds)

  useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => {
      // Deletable drives may get their days left from the server's own check.
      void queryClient.invalidateQueries({ queryKey: ['bee', 'stamps'] })
      void queryClient.invalidateQueries({ queryKey: ['server', 'reclaimable'] })
      // Re-render even when nothing changed, so the note ends on time.
      setTick(tick => tick + 1)
    }, 4_000)

    return () => clearInterval(timer)
  }, [pending, queryClient])

  return pending
}
