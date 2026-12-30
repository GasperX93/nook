import { fetchWithTimeout } from './fetch-timeout'
import { isOwnBee } from './foreign-bee'
import { logger } from './logger'
import { dismissNotification, loadNotifications, pushNotification } from './notifications'
import { getMode } from './funding-monitor'
import { readConfigYaml } from './config'
import { nookRpcUrl } from './rpc'

const POLL_INTERVAL_MS = 60_000
const REFILL_THRESHOLD_PLUR = '5000000000000000' // 0.5 BZZ in PLUR (1 BZZ = 1e16 PLUR)
/**
 * Refill targets (user feedback 2026-09-21: refill churn during heavy
 * bandwidth use — the 0.5→0.7 hysteresis re-triggered every ~0.2 xBZZ).
 * Once the identity reserve exists we can afford real headroom (funds stay
 * withdrawable); BEFORE it exists the small legacy target keeps the
 * onboarding promise honest — "about 4 xBZZ" must still cover the reserve.
 */
const TARGET_DEPOSIT_PLUR = '7000000000000000' // 0.7 BZZ — pre-reserve (onboarding)
const TARGET_DEPOSIT_ESTABLISHED_PLUR = '20000000000000000' // 2.0 BZZ — post-reserve
const WALLET_RESERVE_PLUR = BigInt('5000000000000000') // 0.5 BZZ — never go below this

/** Repeat "topped up" bells within a day are churn-noise; the Activity list keeps the full audit trail. */
const NOTIFY_SUPPRESS_MS = 24 * 60 * 60_000

let pollTimer: ReturnType<typeof setInterval> | null = null
let initialFundDone = false

function getBeeUrl(): string {
  return 'http://127.0.0.1:1633'
}

function getAuthHeaders(): Record<string, string> {
  const password = readConfigYaml().password as string | undefined

  return password ? { Authorization: `Bearer ${password}` } : {}
}

async function beeGet<T>(path: string): Promise<T> {
  const res = await fetchWithTimeout(`${getBeeUrl()}${path}`, { headers: getAuthHeaders() }, 10_000)

  if (!res.ok) throw new Error(`Bee ${path}: ${res.status}`)

  return res.json() as Promise<T>
}

async function beePost<T>(path: string): Promise<T> {
  const res = await fetchWithTimeout(`${getBeeUrl()}${path}`, { method: 'POST', headers: getAuthHeaders() }, 30_000)

  if (!res.ok) throw Object.assign(new Error(`Bee ${path}: ${res.status}`), { status: res.status })

  return res.json() as Promise<T>
}

/**
 * After a deposit is sent, no other for this long. Bee answers a deposit with
 * the transaction's hash as soon as it is SENT (pkg/api/chequebook.go, 2.8.5:
 * no wait for the receipt), so until it is mined the chequebook still reads
 * low — and the next check, a minute later, deposited again. The same holds
 * when the answer never came or was a 5xx: sent or not, we can't know.
 * Kept in memory: a deposit only moves the user's own xBZZ between wallet
 * and chequebook, so one repeated after a restart costs a fee, not funds.
 */
export const DEPOSIT_COOLDOWN_MS = 10 * 60_000

let depositSentAt: number | null = null
let cooldownLogged = false

/**
 * No refill for this long after the user withdraws by hand (Wallet →
 * Withdraw), from the wallet or out of the chequebook. Bee signs the refill
 * and Nook signs the withdraw from the same wallet, so the two can take the
 * same transaction number and spend the same xBZZ; and a withdrawal out of
 * the chequebook takes the balance under the refill line just before the
 * withdraw it was meant to pay for. Seen in the hands-on round of 2026-12-28 — the refill
 * lost, Bee dropped it, and Nook had already reported a "Bandwidth deposit".
 */
export const MANUAL_WITHDRAW_PAUSE_MS = 5 * 60_000

let pausedUntil = 0
let pauseLogged = false

export function pauseChequebookRefill(ms = MANUAL_WITHDRAW_PAUSE_MS): void {
  pausedUntil = Date.now() + ms
  pauseLogged = false
}

export function resetChequebookMonitorForTests(): void {
  depositSentAt = null
  pendingDeposits = []
  cooldownLogged = false
  pausedUntil = 0
  pauseLogged = false
  inFlight = false
  failureLogged = false
}

interface ChequebookBalance {
  totalBalance: string
  availableBalance: string
}

// ─── Reporting a deposit ─────────────────────────────────────────────────────

const TX_HASH = /^0x[0-9a-fA-F]{64}$/
/** A deposit with no receipt after this long is given up on: never reported. */
export const DEPOSIT_RECEIPT_WAIT_MS = 30 * 60_000

/**
 * The deposit waiting to be confirmed. Judged by its receipt on the chain —
 * not by the chequebook balance (it can fall again at once under load) and
 * not by Bee's pending list (it kept a cancelled transaction). In memory: a
 * restart in between loses the notice, never the deposit.
 */
let pendingDeposits: { hash: string; amountPlur: bigint; sentAt: number }[] = []

/** `true` mined and succeeded, `false` mined and reverted, `null` no receipt yet (or the chain could not be asked). */
async function depositMined(hash: string): Promise<boolean | null> {
  try {
    const res = await fetchWithTimeout(
      nookRpcUrl(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }),
      },
      10_000,
    )

    if (!res.ok) return null
    const { result } = (await res.json()) as { result?: { status?: string } | null }

    if (!result || typeof result.status !== 'string') return null

    return result.status === '0x1'
  } catch {
    return null
  }
}

async function reportDepositWhenConfirmed(): Promise<void> {
  // Usually one; a second can be sent while the first still waits.
  for (const deposit of [...pendingDeposits]) await reportOneDeposit(deposit)
}

async function reportOneDeposit(deposit: (typeof pendingDeposits)[number]): Promise<void> {
  const settled = () => {
    pendingDeposits = pendingDeposits.filter(d => d !== deposit)
  }
  const mined = await depositMined(deposit.hash)

  if (mined === null) {
    if (Date.now() - deposit.sentAt >= DEPOSIT_RECEIPT_WAIT_MS) {
      settled()
      logger.warn(`Chequebook deposit ${deposit.hash} has no receipt after 30 minutes — not reported`)
    }

    return
  }
  settled()

  if (!mined) {
    logger.warn(`Chequebook deposit ${deposit.hash} failed on the chain — not reported`)

    return
  }
  logger.info(`Chequebook deposit ${deposit.hash} confirmed`)
  // Feed-only record (#138): internal rebalancing the bell should remember
  // without interrupting anyone — no desktop notification, and repeats
  // within a day stay out of the bell (the Activity list still shows every
  // deposit via the ledger match).
  const lastFunded = loadNotifications().find(n => n.type === 'chequebook-funded')
  const suppressBell = Boolean(lastFunded && Date.now() - lastFunded.createdAt <= NOTIFY_SUPPRESS_MS)
  const notification = pushNotification({
    type: 'chequebook-funded',
    title: 'Bandwidth deposit',
    body: `${(Number(deposit.amountPlur / BigInt('1000000000000')) / 10_000).toFixed(2)} xBZZ moved from your wallet to the bandwidth chequebook.`,
    data: { amountPlur: deposit.amountPlur.toString() },
  })

  // Repeat within a day: keep the record (the Activity ledger reads it for
  // labels) but born-dismissed, so the bell stays quiet.
  if (suppressBell) {
    dismissNotification(notification.id)
    logger.info('Chequebook refill bell suppressed (previous within 24h)')
  }
}

interface WalletInfo {
  bzzBalance: string
  nativeTokenBalance: string
}

/** One check at a time: the first check and the 60 s poll can overlap (a
 * check takes up to a minute), and both would see the low balance and deposit. */
let inFlight = false

export async function checkAndFundChequebook() {
  if (getMode() !== 'light') return

  if (inFlight) return
  inFlight = true

  try {
    await reportDepositWhenConfirmed()

    const balance = await beeGet<ChequebookBalance>('/chequebook/balance')
    const available = BigInt(balance.availableBalance)
    const threshold = BigInt(REFILL_THRESHOLD_PLUR)

    if (available >= threshold) return

    if (Date.now() < pausedUntil) {
      if (!pauseLogged) {
        pauseLogged = true
        logger.info('Chequebook low after a withdrawal by hand — no refill for a few minutes')
      }

      return
    }

    logger.info(`Chequebook balance low (${available} PLUR, threshold ${threshold} PLUR) — attempting refill`)

    const wallet = await beeGet<WalletInfo>('/wallet')
    const walletBzz = BigInt(wallet.bzzBalance)

    if (walletBzz <= WALLET_RESERVE_PLUR) {
      logger.warn(`Wallet BZZ too low to fund chequebook (${walletBzz} PLUR, reserve ${WALLET_RESERVE_PLUR} PLUR)`)

      return
    }

    // Deposit up to TARGET, but never drop wallet below reserve. Headroom
    // only once the identity reserve exists — its ~2 xBZZ purchase must not
    // lose the race for a fresh node's first funds (#130).
    let reserveExists = false

    try {
      const { stamps } = await beeGet<{ stamps?: { label?: string }[] }>('/stamps')

      reserveExists = (stamps ?? []).some(st => st.label === 'nook-system')
    } catch {
      // stamps unreadable — assume pre-reserve, stay conservative
    }
    const target = BigInt(reserveExists ? TARGET_DEPOSIT_ESTABLISHED_PLUR : TARGET_DEPOSIT_PLUR)
    const maxDeposit = walletBzz - WALLET_RESERVE_PLUR
    const depositAmount = maxDeposit < target ? maxDeposit : target

    if (depositAmount <= BigInt(0)) return

    // R5-11: never move funds on a node that isn't provably Nook's own.
    if (!(await isOwnBee())) {
      logger.error('Chequebook deposit skipped — the node on port 1633 is not Nook’s own')

      return
    }

    if (depositSentAt !== null && Date.now() - depositSentAt < DEPOSIT_COOLDOWN_MS) {
      if (!cooldownLogged) {
        cooldownLogged = true
        logger.info('Chequebook still low after a deposit was sent — waiting for it before sending another')
      }

      return
    }

    // Once more, right before it is sent: a withdrawal may have started while
    // this check was reading the wallet.
    if (Date.now() < pausedUntil) return

    logger.info(`Depositing ${depositAmount} PLUR into chequebook`)
    // Noted before it is sent: a deposit with no answer may still go through.
    depositSentAt = Date.now()
    cooldownLogged = false

    let sent: { transactionHash?: unknown } | null

    try {
      sent = await beePost<{ transactionHash?: unknown } | null>(`/chequebook/deposit?amount=${depositAmount}`)
    } catch (error) {
      const status = (error as { status?: number } | null)?.status

      // Bee refused it outright (4xx: e.g. not enough funds) — nothing was sent.
      if (typeof status === 'number' && status >= 400 && status < 500) depositSentAt = null

      throw error
    }

    // Reported once the chain confirms it (below), not now: "sent" is not
    // "arrived" — a deposit can be dropped or replaced after Bee answered.
    if (typeof sent?.transactionHash === 'string' && TX_HASH.test(sent.transactionHash)) {
      pendingDeposits.push({ hash: sent.transactionHash, amountPlur: depositAmount, sentAt: Date.now() })
      logger.info(`Chequebook deposit sent (${sent.transactionHash})`)
    } else {
      logger.warn('Chequebook deposit sent, but Bee gave no transaction hash — it will not be reported')
    }
  } catch (err) {
    // Non-fatal — retry next interval. Chequebook may not be deployed yet
    // during early startup, and Bee returns transient 500s while cheques
    // settle. Log loudly once per streak so silent skips are visible.
    if (!failureLogged) {
      failureLogged = true
      logger.warn(`Chequebook monitor check failed (will keep retrying quietly): ${err}`)
    }

    return
  } finally {
    inFlight = false
  }
  failureLogged = false
}

let failureLogged = false

/**
 * Start the chequebook monitor. Called after Bee launches.
 * In light mode: does an initial fund attempt after a delay (wait for Bee to deploy chequebook),
 * then polls every 60s.
 */
export function startChequebookMonitor() {
  if (pollTimer) return

  if (getMode() !== 'light') return

  logger.info('Starting chequebook monitor (polling every 60s)')

  // Delay initial check to give Bee time to deploy the chequebook contract
  setTimeout(async () => {
    if (!initialFundDone) {
      await checkAndFundChequebook()
      initialFundDone = true
    }
  }, 30_000)

  pollTimer = setInterval(async () => checkAndFundChequebook(), POLL_INTERVAL_MS)
}

/**
 * Called when funding monitor switches from ultra-light to light mode.
 * Bee is restarting — schedule chequebook funding after it's ready.
 */
export function onLightModeSwitch() {
  initialFundDone = false
  stopChequebookMonitor()

  // Give Bee time to start + deploy chequebook, then start monitoring
  setTimeout(() => startChequebookMonitor(), 45_000)
}

export function stopChequebookMonitor() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}
