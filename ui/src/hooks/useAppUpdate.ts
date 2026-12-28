import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { serverApi } from '../api/server'

/**
 * A newer Nook, and the one Update button for it (sidebar + Settings).
 * On Mac and Windows the update downloads in the background and Update
 * restarts Nook into it (server update-checker.ts); elsewhere the button is a
 * download link. While Nook restarts, the page reloads itself once the new
 * version answers, so the dashboard isn't left on the old code.
 */
/**
 * How long "Updating…" may last. The server gives up by itself when Nook
 * cannot quit; this covers the other case — Nook quit and did not come back,
 * so nothing is left to answer. The page keeps asking after this, and still
 * reloads by itself once Nook is opened again.
 */
export const UPDATE_RESTART_LIMIT_MS = 2 * 60_000

/** Shown when Nook closed for an update and has not come back. */
export const NOT_BACK_HINT =
  "Nook closed to update and hasn't come back. Open it again from Applications (Mac) or the Start menu (Windows); this page reloads by itself."

export function useAppUpdate() {
  const queryClient = useQueryClient()
  const [clicked, setClicked] = useState(false)
  const [notBack, setNotBack] = useState(false)
  const { data: info, isError: unreachable } = useQuery({
    queryKey: ['server', 'update'],
    queryFn: serverApi.getUpdateInfo,
    // A local call: every minute, so the button turns into Update soon after
    // the updater finds a version; faster while it downloads or a click waits.
    refetchInterval: query =>
      query.state.data?.installRequested || query.state.data?.updater === 'downloading' ? 5_000 : 60_000,
    retry: false,
  })

  const available = Boolean(info?.updateAvailable)
  const canInstall =
    available && (info?.updater === 'downloading' || info?.updater === 'ready' || info?.updater === 'installing')
  // Hung download (server STUCK_AFTER_MS): the link, and a restart retries it.
  const stuck = available && info?.updater === 'stuck'
  // Update didn't restart Nook; the update is prepared, quitting and reopening finishes it.
  const reopen = available && info?.updater === 'installFailed'
  const busy = canInstall && (clicked || Boolean(info?.installRequested) || info?.updater === 'installing')
  const current = info?.current

  // Restarting: reload as soon as a different version answers.
  useEffect(() => {
    if (!busy || !current) return
    const timer = setInterval(async () => {
      try {
        const response = await fetch('/info')
        const { version } = (await response.json()) as { version?: string }

        if (version && version !== current) window.location.reload()
      } catch {
        // Nook is down mid-restart — keep asking.
      }
    }, 3_000)

    return () => clearInterval(timer)
  }, [busy, current])

  // The clock for "hasn't come back" starts when Nook is due to restart, not
  // while the update is still downloading: on a slow connection that takes
  // longer than the limit, with Nook open the whole time.
  // (Nook no longer answering counts as restarting whatever it last said.)
  const restarting = busy && (info?.updater !== 'downloading' || unreachable)

  // Restarting for too long: say so, with what to do.
  useEffect(() => {
    if (!restarting) {
      setNotBack(false)

      return
    }
    const timer = setTimeout(() => setNotBack(true), UPDATE_RESTART_LIMIT_MS)

    return () => clearTimeout(timer)
  }, [restarting])

  async function update() {
    setClicked(true)
    try {
      await serverApi.installUpdate()
    } catch {
      setClicked(false)
    }
    await queryClient.invalidateQueries({ queryKey: ['server', 'update'] })
  }

  return { info, available, canInstall, stuck, reopen, busy, notBack: restarting && notBack, update }
}
