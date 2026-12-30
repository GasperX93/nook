import { existsSync, readFileSync, writeFileSync } from 'fs'

import { readConfigYaml } from './config'
import { fetchWithTimeout } from './fetch-timeout'
import { isOwnBee } from './foreign-bee'
import { logger } from './logger'
import { pushNotification } from './notifications'
import { getPath } from './path'

/**
 * Auto-extend monitor (#129) — keeps opted-in drives alive by topping up
 * their batches before expiry, from the node wallet, without the user
 * remembering to.
 *
 * A drive that silently expires is data loss on a timer; this monitor turns
 * keeping a drive alive into a one-time decision. Sibling of the funding and
 * chequebook monitors: server-side, so it works with the dashboard closed
 * (Nook itself must be running — there is no push channel to a closed app).
 *
 * Decision: enabled drive AND live batchTTL < threshold (10 days) → topup by
 * the drive's chosen duration, via the SAME Bee call the manual Extend uses
 * (`PATCH /stamps/topup/:id/:amount`). Topup is a chain operation, not a
 * stamped chunk write — the reclaimable poison guards do not (and must not)
 * apply, so both drive types are supported.
 *
 * Honesty: failures are recorded per drive and surfaced through /status —
 * the UI turns them into a loud banner, because silence here is a countdown.
 */

export interface AutoExtendEntry {
  enabled: boolean
  /** Duration to add per extension — same options as the manual Extend flow. */
  months: number
  /** Unix ms of the last successful auto-extension. */
  lastExtendedAt?: number
  /** Present while the last attempt failed; cleared on success. */
  lastFailure?: { at: number; reason: string; pending?: PendingCharge }
  /** Unix ms — 'upcoming-charge' was sent for the current lead window (#138). */
  notifiedUpcomingAt?: number
  /** Unix ms — 'charge-blocked' was sent for the current failure (#138). */
  notifiedBlockedAt?: number
}

export interface AutoExtendFailure {
  batchId: string
  ttlDays: number | null
  reason: string
  at: number
}

const SETTINGS_FILE = 'auto-extend.json'

const DAY_SECONDS = 86_400
/** Extend when live TTL drops below this. Env override for live testing. */
export const THRESHOLD_SECONDS = (Number(process.env.NOOK_AUTOEXTEND_THRESHOLD_DAYS) || 10) * DAY_SECONDS

/** Check cadence. Env override (minutes) for live testing — like the
 * threshold override, it only applies when set at launch; normal launches
 * always get the production value. */
const CHECK_INTERVAL_MS = (Number(process.env.NOOK_AUTOEXTEND_CHECK_MINUTES) || 6 * 60) * 60_000
/** While any failure persists, retry hourly (never slower than the cadence). */
const FAILURE_RETRY_MS = Math.min(60 * 60_000, CHECK_INTERVAL_MS)
/** First check shortly after startup, once Bee has had time to come up. */
/** After a pass that could not check anything (Bee not ready): soon, so a drive near its end is not left for hours. */
const SKIPPED_RETRY_MS = Math.min(5 * 60_000, CHECK_INTERVAL_MS)
const INITIAL_DELAY_MS = 3 * 60_000

const SECONDS_PER_BLOCK = 5 // Gnosis
const BLOCKS_PER_MONTH = BigInt((30 * DAY_SECONDS) / SECONDS_PER_BLOCK)
/** A batchstore answer is only trusted while the chain view is near the tip. */
const TRUSTED_CHAIN_LAG_BLOCKS = 120

function settingsPath(): string {
  return getPath(SETTINGS_FILE)
}

export function getAutoExtendSettings(): Record<string, AutoExtendEntry> {
  try {
    if (!existsSync(settingsPath())) return {}
    const data = JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Record<string, AutoExtendEntry>

    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch (error) {
    logger.error(`auto-extend settings unreadable: ${error}`)

    return {}
  }
}

function saveSettings(settings: Record<string, AutoExtendEntry>): void {
  writeFileSync(settingsPath(), JSON.stringify(settings, null, 2))
}

export function setAutoExtendSetting(batchId: string, enabled: boolean, months: number): AutoExtendEntry {
  const id = batchId.toLowerCase()

  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`Invalid batch ID: ${batchId}`)

  if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error(`Invalid duration: ${months} months`)
  const settings = getAutoExtendSettings()
  const entry: AutoExtendEntry = { ...settings[id], enabled, months }
  const out = entry.lastFailure

  // A fresh decision clears stale failure state either way: disabled drives
  // shouldn't warn, and re-enabling deserves a clean retry. Except the note
  // of an extension that is still out: saving the setting again (the failure
  // banner sends people here) must not make the next pass pay a second time.
  if (!(out?.pending && Date.now() - out.at < PENDING_CHARGE_MS)) delete entry.lastFailure
  settings[id] = entry
  saveSettings(settings)

  return entry
}

/**
 * Change only the duration of a drive that already has a setting; everything
 * else (on/off, a recorded failure, notice flags) stays. True when it changed.
 */
export function setAutoExtendMonths(batchId: string, months: number): boolean {
  const id = batchId.toLowerCase()
  const settings = getAutoExtendSettings()
  const entry = settings[id]

  if (!entry || entry.months === months) return false
  settings[id] = { ...entry, months }
  saveSettings(settings)

  return true
}

/** Failures for /status — the UI banner keys on these. */
export function getAutoExtendFailures(): AutoExtendFailure[] {
  const failures: AutoExtendFailure[] = []

  for (const [batchId, entry] of Object.entries(getAutoExtendSettings())) {
    if (entry.enabled && entry.lastFailure) {
      failures.push({ batchId, ttlDays: null, reason: entry.lastFailure.reason, at: entry.lastFailure.at })
    }
  }

  return failures
}

// ─── Bee access (same auth pattern as chequebook-monitor) ────────────────────

function getBeeUrl(): string {
  return 'http://127.0.0.1:1633'
}

function getAuthHeaders(): Record<string, string> {
  const password = readConfigYaml().password as string | undefined

  return password ? { Authorization: `Bearer ${password}` } : {}
}

/** Injectable for tests — never hit a real Bee from jest. */
export type BeeFetch = (path: string, init?: { method?: string }, timeoutMs?: number) => Promise<Response>

const realBeeFetch: BeeFetch = async (path, init, timeoutMs = 15_000) =>
  fetchWithTimeout(`${getBeeUrl()}${path}`, { ...init, headers: getAuthHeaders() }, timeoutMs)

// ─── Decision logic (pure, tested) ───────────────────────────────────────────

export function shouldExtend(
  entry: AutoExtendEntry,
  ttlSeconds: number,
  thresholdSeconds = THRESHOLD_SECONDS,
): boolean {
  return entry.enabled && ttlSeconds > 0 && ttlSeconds < thresholdSeconds
}

/** amount per chunk for `months` at `currentPrice` — same math as manual Extend. */
export function topupAmount(months: number, currentPrice: string): bigint {
  return BigInt(currentPrice) * BLOCKS_PER_MONTH * BigInt(months)
}

/**
 * Advance-notice window (#138): warn before the charge, scaled so short
 * drives get proportionate notice instead of nagging — a 1-month auto-extend
 * warns ~10 days after purchase with a flat 10-day lead, which reads as noise.
 */
export function leadSeconds(months: number): number {
  return Math.min(10 * DAY_SECONDS, Math.floor((months * 30 * DAY_SECONDS) / 3))
}

/** PLUR → xBZZ display string with 4 decimals (BigInt-literal-free for ES5). */
export function formatXbzz(totalPlur: bigint): string {
  return (Number(totalPlur / BigInt('1000000000000')) / 10_000).toFixed(2)
}

// ─── The check ───────────────────────────────────────────────────────────────

const inFlight = new Set<string>()

/**
 * How a pass ended. `skipped`: nothing could be checked (Bee not answering,
 * its chain view behind, wallet unreadable) — no drive was looked at, so the
 * next pass must come soon, not in six hours.
 */
export type ExtendPassResult = 'ok' | 'failures' | 'skipped'

/** When the next pass runs after one that ended this way. */
export function nextCheckDelay(result: ExtendPassResult): number {
  if (result === 'skipped') return SKIPPED_RETRY_MS

  return result === 'failures' ? FAILURE_RETRY_MS : CHECK_INTERVAL_MS
}

/**
 * One pass over all enabled drives. Returns true when any failure is
 * outstanding.
 */
export async function runExtendCheck(beeFetch: BeeFetch = realBeeFetch): Promise<boolean> {
  return (await runExtendPass(beeFetch)) === 'failures' || getAutoExtendFailures().length > 0
}

// A skipped pass is logged once, not every few minutes while Bee stays off.
let skipLogged = false

function skipped(reason: string): ExtendPassResult {
  if (!skipLogged) logger.info(`auto-extend: ${reason} — skipping, checking again in a few minutes`)
  skipLogged = true

  return 'skipped'
}

/** One pass over all enabled drives, with how it ended (for the scheduler). */
export async function runExtendPass(beeFetch: BeeFetch = realBeeFetch): Promise<ExtendPassResult> {
  const settings = getAutoExtendSettings()
  const enabled = Object.entries(settings).filter(([, e]) => e.enabled)

  if (enabled.length === 0) return 'ok'

  // Never act on a lagging chain view — TTLs and prices would be stale, and
  // a 404 from the batchstore could be sync-incompleteness, not expiry.
  let currentPrice: string

  try {
    const chainRes = await beeFetch('/chainstate')

    if (!chainRes.ok) throw new Error(`chainstate ${chainRes.status}`)
    const chain = (await chainRes.json()) as { chainTip?: number; block?: number; currentPrice?: string }

    if (
      typeof chain.chainTip !== 'number' ||
      typeof chain.block !== 'number' ||
      chain.chainTip - chain.block >= TRUSTED_CHAIN_LAG_BLOCKS ||
      !chain.currentPrice
    ) {
      return skipped('chain view lagging or incomplete')
    }
    currentPrice = chain.currentPrice
  } catch (error) {
    return skipped(`Bee unavailable (${error})`)
  }

  let bzzBalance: bigint

  try {
    const walletRes = await beeFetch('/wallet')

    if (!walletRes.ok) throw new Error(`wallet ${walletRes.status}`)
    bzzBalance = BigInt(((await walletRes.json()) as { bzzBalance: string }).bzzBalance)
  } catch (error) {
    return skipped(`wallet unreadable (${error})`)
  }
  skipLogged = false

  // Drive names for notification copy — Bee's stamp list carries the labels
  // for every locally-issued batch (both drive types). Best-effort.
  const labels = new Map<string, string>()

  try {
    const stampsRes = await beeFetch('/stamps')

    if (stampsRes.ok) {
      const { stamps } = (await stampsRes.json()) as { stamps?: { batchID: string; label?: string }[] }

      for (const s of stamps ?? []) {
        if (s.label) labels.set(s.batchID.toLowerCase(), s.label)
      }
    }
  } catch {
    // Labels degrade to short batch ids.
  }

  for (const [batchId, entry] of enabled) {
    if (inFlight.has(batchId)) continue
    inFlight.add(batchId)
    try {
      const spent = await checkOneBatch(
        beeFetch,
        batchId,
        entry,
        currentPrice,
        bzzBalance,
        labels.get(batchId) ?? `${batchId.slice(0, 8)}…`,
      )

      // What one drive spent is gone for the next — judge each against the
      // wallet as it actually is, not as it was when the pass started.
      bzzBalance -= spent
    } finally {
      inFlight.delete(batchId)
    }
  }

  return getAutoExtendFailures().length > 0 ? 'failures' : 'ok'
}

/**
 * An extension Bee stopped waiting for (504 since Bee 2.8.4): the transaction
 * is still out. If the drive turns out extended on a later pass, this is the
 * charge to put on record.
 */
interface PendingCharge {
  driveLabel: string
  months: number
  amountXbzz: string
  amountPlur: string
  /** The drive's time left when the extension was sent. */
  ttlBefore: number
}

/** A transaction not mined two hours after Bee stopped waiting is taken as lost. */
const PENDING_CHARGE_MS = 2 * 60 * 60_000

/**
 * Whether the drive's time now shows that the pending extension landed: soon
 * after it was sent, and longer by at least half of what it was to add (a
 * drive extended by hand in between can't be told apart — rare, same amount).
 */
export function pendingChargeLanded(pending: PendingCharge, sentAt: number, ttlNow: number, now = Date.now()): boolean {
  const added = pending.months * 30 * DAY_SECONDS

  return now - sentAt < PENDING_CHARGE_MS && ttlNow >= pending.ttlBefore + added / 2
}

function recordFailure(batchId: string, reason: string, pending?: PendingCharge): void {
  const settings = getAutoExtendSettings()
  const entry = settings[batchId]

  if (!entry) return
  logger.error(`auto-extend failed for ${batchId.slice(0, 8)}: ${reason}`)
  const out = entry.lastFailure

  // A later failure of another kind (the drive could not be read while Bee
  // was starting, say) must not replace the note of an extension that is
  // still out: without it the next pass would pay a second time.
  if (!pending && out?.pending && Date.now() - out.at < PENDING_CHARGE_MS) return
  entry.lastFailure = { at: Date.now(), reason, ...(pending ? { pending } : {}) }
  settings[batchId] = entry
  saveSettings(settings)
}

/** The drive is gone from the chain: one bell notice, then auto-extend off. */
function stopForExpiredDrive(batchId: string, label: string): void {
  const settings = getAutoExtendSettings()
  const entry = settings[batchId]

  if (!entry) return
  entry.enabled = false
  delete entry.lastFailure
  delete entry.notifiedUpcomingAt
  delete entry.notifiedBlockedAt
  settings[batchId] = entry
  saveSettings(settings)
  pushNotification({
    type: 'info',
    title: `Drive "${label}" has expired`,
    body: 'It can no longer be extended, so automatic extension was switched off for it.',
    link: '/drive',
    data: { batchId },
  })
  logger.info(`auto-extend: ${batchId.slice(0, 8)} has expired — switched off for this drive`)
}

function recordSuccess(batchId: string): void {
  const settings = getAutoExtendSettings()
  const entry = settings[batchId]

  if (!entry) return
  entry.lastExtendedAt = Date.now()
  delete entry.lastFailure
  // The charge cycle is over — the next lead window notifies afresh.
  delete entry.notifiedUpcomingAt
  delete entry.notifiedBlockedAt
  settings[batchId] = entry
  saveSettings(settings)
}

/** Set or clear the per-cycle notification flags (#138 dedupe). */
function setNotifyFlag(batchId: string, flag: 'notifiedUpcomingAt' | 'notifiedBlockedAt', value: number | null): void {
  const settings = getAutoExtendSettings()
  const entry = settings[batchId]

  if (!entry) return

  if (value === null) delete entry[flag]
  else entry[flag] = value
  settings[batchId] = entry
  saveSettings(settings)
}

async function readTtl(beeFetch: BeeFetch, batchId: string): Promise<{ ttl: number; depth: number } | 'gone' | null> {
  const res = await beeFetch(`/batches/${batchId}`)

  if (res.status === 404) return 'gone'

  if (!res.ok) return null
  const body = (await res.json()) as { batchTTL?: number; depth?: number }

  return typeof body.batchTTL === 'number' && typeof body.depth === 'number'
    ? { ttl: body.batchTTL, depth: body.depth }
    : null
}

async function checkOneBatch(
  beeFetch: BeeFetch,
  batchId: string,
  entry: AutoExtendEntry,
  currentPrice: string,
  bzzBalance: bigint,
  label: string,
): Promise<bigint> {
  // Returns the PLUR actually spent, so the caller can decrement its running
  // balance — two drives due in one pass must not both be judged against the
  // same starting balance (the second charge would fail with a raw chain
  // error instead of the honest 'balance too low' notice).
  try {
    const batch = await readTtl(beeFetch, batchId)

    if (batch === 'gone') {
      // Chain is synced (checked above), so a 404 is real expiry — nothing to
      // extend anymore. Say it once in the bell and switch auto-extend off for
      // this drive: left on, the same failure came back as a banner on every
      // start, with nothing the person could do about it.
      stopForExpiredDrive(batchId, label)

      return BigInt(0)
    }

    if (batch === null) {
      recordFailure(batchId, 'Could not read the drive from the node')

      return BigInt(0)
    }

    const amount = topupAmount(entry.months, currentPrice)
    const totalCost = amount << BigInt(batch.depth)
    const costXbzz = formatXbzz(totalCost)

    if (!shouldExtend(entry, batch.ttl)) {
      // An extension Bee stopped waiting for went through after all: record the charge.
      const late = entry.lastFailure?.pending

      if (late && entry.lastFailure && pendingChargeLanded(late, entry.lastFailure.at, batch.ttl)) {
        const { ttlBefore: _ttlBefore, ...charge } = late

        pushNotification({
          type: 'charge-executed',
          title: `Extended drive "${late.driveLabel}" by ${late.months} month${late.months === 1 ? '' : 's'}`,
          body: `${late.amountXbzz} xBZZ was spent from your wallet to keep this drive alive.`,
          link: '/drive',
          data: { batchId, ...charge },
          desktop: true,
        })
      }

      // Healthy — make sure no stale failure keeps a banner alive.
      if (entry.lastFailure) recordSuccessLikeClear(batchId)

      const lead = leadSeconds(entry.months)

      if (batch.ttl < THRESHOLD_SECONDS + lead) {
        // Lead window (#138): the charge is coming — say so once per cycle,
        // with enough time to disable or fund. Estimates are marked ~ (the
        // network price moves between now and the charge).
        if (!entry.notifiedUpcomingAt) {
          const daysUntil = Math.max(1, Math.ceil((batch.ttl - THRESHOLD_SECONDS) / DAY_SECONDS))

          pushNotification({
            type: 'upcoming-charge',
            title: `Drive "${label}" will extend automatically`,
            body: `In about ${daysUntil} day${daysUntil === 1 ? '' : 's'}: +${entry.months} month${
              entry.months === 1 ? '' : 's'
            } for ~${costXbzz} xBZZ from your wallet. Turn it off under Extend storage if you don't want this.`,
            link: `/drive?extend=${batchId}`,
            data: { batchId, months: entry.months, estXbzz: costXbzz },
            desktop: true,
          })
          setNotifyFlag(batchId, 'notifiedUpcomingAt', Date.now())
        }

        // Early balance check: warn NOW if the wallet can't cover the coming
        // charge — waiting for the charge to fail wastes the whole lead time.
        if (totalCost > bzzBalance && !entry.notifiedBlockedAt) {
          pushNotification({
            type: 'charge-blocked',
            title: `Drive "${label}" can't be extended — balance too low`,
            body: `The automatic extension (~${costXbzz} xBZZ) is due in about ${Math.max(
              1,
              Math.ceil((batch.ttl - THRESHOLD_SECONDS) / DAY_SECONDS),
            )} days but your wallet doesn't cover it. Add xBZZ or the drive will expire.`,
            link: '/account?tab=wallet',
            data: { batchId, estXbzz: costXbzz },
            desktop: true,
          })
          setNotifyFlag(batchId, 'notifiedBlockedAt', Date.now())
        }
      } else if (entry.notifiedUpcomingAt || entry.notifiedBlockedAt) {
        // Left the window (manual extend, settings change) — reset the cycle.
        setNotifyFlag(batchId, 'notifiedUpcomingAt', null)
        setNotifyFlag(batchId, 'notifiedBlockedAt', null)
      }

      return BigInt(0)
    }

    // An extension whose fate is unknown is still out: paying now could pay
    // twice. Wait until the drive shows it (handled above) or until it is old
    // enough to be taken as lost.
    if (entry.lastFailure?.pending && Date.now() - entry.lastFailure.at < PENDING_CHARGE_MS) {
      logger.info(`auto-extend: ${batchId.slice(0, 8)} has an extension still out — not paying again yet`)

      return BigInt(0)
    }

    if (totalCost > bzzBalance) {
      recordFailure(batchId, `Not enough xBZZ (needs ~${costXbzz} xBZZ)`)

      if (!entry.notifiedBlockedAt) {
        pushNotification({
          type: 'charge-blocked',
          title: `Drive "${label}" couldn't be extended — balance too low`,
          body: `The automatic extension needs ~${costXbzz} xBZZ. Add funds before the drive expires (${Math.floor(
            batch.ttl / DAY_SECONDS,
          )} days left) — Nook keeps retrying hourly.`,
          link: '/account?tab=wallet',
          data: { batchId, estXbzz: costXbzz },
          desktop: true,
        })
        setNotifyFlag(batchId, 'notifiedBlockedAt', Date.now())
      }

      return BigInt(0)
    }

    // Re-read right before paying — a manual extend may have just landed, and
    // a double topup would silently double-spend.
    const fresh = await readTtl(beeFetch, batchId)

    if (fresh === 'gone' || fresh === null || !shouldExtend(entry, fresh.ttl)) return BigInt(0)

    // R5-11: never pay from a node that isn't provably Nook's own.
    if (!(await isOwnBee())) {
      logger.error(`auto-extend: ${batchId.slice(0, 8)} skipped — the node on port 1633 is not Nook’s own`)

      return BigInt(0)
    }

    // What is put on record when the payment's fate is unknown: later passes
    // hold off (above) and, once the drive shows it, record the charge.
    const out: PendingCharge = {
      driveLabel: label,
      months: entry.months,
      amountXbzz: costXbzz,
      amountPlur: totalCost.toString(),
      ttlBefore: fresh.ttl,
    }
    let topup: Response

    try {
      // Chain transaction — generous timeout, mined before Bee responds.
      topup = await beeFetch(`/stamps/topup/${batchId}/${amount.toString()}`, { method: 'PATCH' }, 180_000)
    } catch (error) {
      // No answer at all (Bee stopped, the request was cut off): it may have
      // been sent.
      logger.error(`auto-extend: no answer for ${batchId.slice(0, 8)}: ${String((error as Error)?.message ?? error)}`)
      recordFailure(batchId, 'The node gave no answer — the extension may still go through', out)

      return BigInt(0)
    }

    if (topup.status === 504) {
      // Not failed: Bee stopped waiting after 120 s.
      recordFailure(batchId, 'The extension is still being confirmed on the network', out)

      return BigInt(0)
    }

    if (!topup.ok) {
      // 5xx: Bee answers 500 for errors it has no name for, also after the
      // payment was sent (pending-purchase.ts) — unknown. 4xx: refused.
      recordFailure(
        batchId,
        topup.status >= 500
          ? `The node gave no clear answer (${topup.status}) — the extension may still go through`
          : `Extension transaction failed (${topup.status})`,
        topup.status >= 500 ? out : undefined,
      )

      return BigInt(0)
    }
    recordSuccess(batchId)
    // The permanent record of the charge (#138) — also the ledger entry the
    // wallet Activity list consumes (#139).
    pushNotification({
      type: 'charge-executed',
      title: `Extended drive "${label}" by ${entry.months} month${entry.months === 1 ? '' : 's'}`,
      body: `${costXbzz} xBZZ was spent from your wallet to keep this drive alive.`,
      link: '/drive',
      data: {
        batchId,
        driveLabel: label,
        months: entry.months,
        amountXbzz: costXbzz,
        amountPlur: totalCost.toString(),
      },
      desktop: true,
    })
    logger.info(
      `auto-extend: extended ${batchId.slice(0, 8)} by ${entry.months} month(s) (ttl was ${Math.floor(
        batch.ttl / DAY_SECONDS,
      )}d)`,
    )

    return totalCost
  } catch (error) {
    recordFailure(batchId, String((error as Error)?.message ?? error))

    return BigInt(0)
  }
}

function recordSuccessLikeClear(batchId: string): void {
  const settings = getAutoExtendSettings()
  const entry = settings[batchId]

  if (!entry) return
  delete entry.lastFailure
  settings[batchId] = entry
  saveSettings(settings)
}

// ─── Scheduler ───────────────────────────────────────────────────────────────

let timer: ReturnType<typeof setTimeout> | null = null

export function startExtendMonitor(): void {
  const schedule = (delayMs: number) => {
    timer = setTimeout(async () => {
      let result: ExtendPassResult = 'ok'

      try {
        result = await runExtendPass()
      } catch (error) {
        logger.error(`auto-extend check crashed: ${error}`)
      }
      schedule(nextCheckDelay(result))
    }, delayMs)
  }

  schedule(INITIAL_DELAY_MS)
  logger.info(`auto-extend monitor started (threshold ${THRESHOLD_SECONDS / DAY_SECONDS}d)`)
}

export function stopExtendMonitor(): void {
  if (timer) clearTimeout(timer)
  timer = null
}
