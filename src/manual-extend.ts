import { isBatchDepth, isBatchId, isPositiveAmount } from './input-checks'
import { purchaseCostPlur } from './purchases'

/**
 * "Extend drive" by hand, done by Nook's server instead of the dashboard.
 *
 * The dashboard used to ask Bee itself (in the packaged app it talks to Bee
 * directly, not through /bee-api), so Nook never saw the payment — no name
 * for it in the wallet Activity — and nothing but a missing button stopped a
 * size change on a deletable drive, which would break its slot ledger.
 *
 * Order, as before: the time part (top-up, the only part that costs) first,
 * the size part (dilute) after it. The payment is put on record the moment
 * Bee confirms it, BEFORE the size part runs — and when only the size part
 * fails the answer still says the payment went through, so nobody pays twice
 * because of an error message.
 */

export type BeeFetch = (path: string, init?: RequestInit, timeoutMs?: number) => Promise<Response>

export interface ManualExtendDeps {
  beeFetch: BeeFetch
  isReclaimable: (batchId: string) => boolean
  /** Nook found another node on its ports at launch (foreign-bee.ts, the blocking screen). */
  isForeignBee: () => boolean
  recordTopup: (record: { batchId: string; label?: string; amountPlur: string }) => void
  log: (message: string) => void
}

export interface ManualExtendAnswer {
  status: number
  body: Record<string, unknown>
}

export const SIZE_CHANGE_REFUSED_MESSAGE =
  'This drive can’t change size: it keeps its own record of every slot, laid out for the size it was made with.'

export const EXTEND_PENDING_MESSAGE =
  'This is taking longer than usual to confirm on the network. Don’t repeat it yet — check the drive again in a few minutes.'

export const NOT_ENOUGH_MESSAGE = 'Not enough xBZZ. Add xBZZ to your wallet first.'

/** Bee waits up to 120 s for a transaction (504 after that); a little more here, so its own answer wins. */
const CHAIN_CALL_TIMEOUT_MS = 180_000

function refuse(status: number, message: string): ManualExtendAnswer {
  return { status, body: { message } }
}

/** Bee's own words for an error, when it gave any. */
async function beeMessage(response: Response): Promise<string | undefined> {
  const text = await response.text().catch(() => '')

  try {
    const message = (JSON.parse(text) as { message?: unknown }).message

    return typeof message === 'string' && message ? message : undefined
  } catch {
    return text.trim() || undefined
  }
}

export async function runManualExtend(body: unknown, deps: ManualExtendDeps): Promise<ManualExtendAnswer> {
  const { batchId, amount, depth } = (body ?? {}) as Record<string, unknown>

  if (!isBatchId(batchId)) return refuse(400, 'Not a valid drive id')

  if (!isPositiveAmount(amount)) return refuse(400, 'amount must be a whole number above zero')

  const resize = depth !== undefined && depth !== null

  if (resize && !isBatchDepth(depth)) return refuse(400, 'Not a valid size')

  // Before anything is paid: a refused size change must not leave a top-up
  // behind that was priced for the bigger size.
  if (resize && deps.isReclaimable(batchId)) return refuse(409, SIZE_CHANGE_REFUSED_MESSAGE)

  // As the /bee-api proxy does: never pay from a node Nook knows is not its own.
  if (deps.isForeignBee()) return refuse(503, 'Another node is using Nook’s ports. Nothing was paid.')

  // The size the chain has: the contract charges amount × 2^(that depth).
  // /stamps can show an older, smaller size (lib/extend-plan.ts in the UI).
  let chainDepth: number

  try {
    const response = await deps.beeFetch(`/batches/${batchId}`)

    if (response.status === 404) {
      await response.body?.cancel().catch((): void => undefined)

      return refuse(404, 'This drive is not on the network (expired, or not confirmed yet). Nothing was paid.')
    }

    if (!response.ok) throw new Error(`Bee /batches: ${response.status}`)
    chainDepth = Number(((await response.json()) as { depth?: unknown }).depth)

    if (!isBatchDepth(chainDepth)) throw new Error('Bee gave no size for the drive')
  } catch (error) {
    deps.log(`manual extend: drive ${batchId.slice(0, 8)} unreadable, nothing sent: ${String(error)}`)

    return refuse(503, 'Your node isn’t ready to extend this drive yet. Nothing was paid — try again in a minute.')
  }

  if (resize && (depth as number) <= chainDepth) return refuse(400, 'The drive already has this size or a bigger one')

  // The drive's name, for the Activity entry. Not worth failing a payment over.
  let label: string | undefined

  try {
    const response = await deps.beeFetch(`/stamps/${batchId}`)

    if (response.ok) label = ((await response.json()) as { label?: string }).label || undefined
    else await response.body?.cancel().catch((): void => undefined)
  } catch {
    // no name
  }

  // ── The time part: the payment ────────────────────────────────────────────
  let topup: Response

  try {
    topup = await deps.beeFetch(`/stamps/topup/${batchId}/${amount}`, { method: 'PATCH' }, CHAIN_CALL_TIMEOUT_MS)
  } catch (error) {
    // No answer at all (Bee stopped, the request was cut off): sent or not, we can't know.
    deps.log(`manual extend: no answer for the top-up of ${batchId.slice(0, 8)}: ${String(error)}`)

    return { status: 504, body: { message: EXTEND_PENDING_MESSAGE, pending: true } }
  }

  if (!topup.ok) {
    const message = await beeMessage(topup)

    deps.log(`manual extend: top-up of ${batchId.slice(0, 8)} answered ${topup.status} ${message ?? ''}`)

    // Bee's status goes on unchanged: 504 = it stopped waiting, the payment is
    // still out; 402 = not enough xBZZ. Both get the words the dashboard showed
    // for them before; anything else keeps Bee's own.
    if (topup.status === 504) return { status: 504, body: { message: EXTEND_PENDING_MESSAGE, pending: true } }

    if (topup.status === 402) return refuse(402, NOT_ENOUGH_MESSAGE)

    // Any other 5xx: Bee answers 500 for errors it has no name for, also after
    // the payment was sent (as auto-extend treats it, extend-monitor.ts).
    if (topup.status >= 500) {
      return {
        status: topup.status,
        body: {
          message: `The node gave no clear answer (${topup.status}), so the extension may still go through. Check the drive in a few minutes before trying again.`,
          pending: true,
        },
      }
    }

    return refuse(topup.status, message ?? `The node answered ${topup.status}`)
  }
  await topup.body?.cancel().catch((): void => undefined)

  // Paid. On record now, whatever happens to the size part.
  deps.recordTopup({ batchId, label, amountPlur: purchaseCostPlur(amount, chainDepth) })

  if (!resize) return { status: 200, body: { batchID: batchId, extended: true, resized: null } }

  // ── The size part: costs nothing itself, spreads what was just paid ───────
  let sizeProblem: string
  let sizePending = false

  try {
    const dilute = await deps.beeFetch(`/stamps/dilute/${batchId}/${depth}`, { method: 'PATCH' }, CHAIN_CALL_TIMEOUT_MS)

    if (dilute.ok) {
      await dilute.body?.cancel().catch((): void => undefined)

      return { status: 200, body: { batchID: batchId, extended: true, resized: 'done' } }
    }
    // The same rule as for the payment: 504 = Bee stopped waiting, any other
    // 5xx = no clear answer, possibly after the change was sent. Only a 4xx
    // refusal means the size did not change.
    sizePending = dilute.status >= 500
    sizeProblem = (await beeMessage(dilute)) ?? `the node answered ${dilute.status}`
  } catch (error) {
    sizePending = true
    sizeProblem = String((error as Error)?.message ?? error)
  }
  deps.log(`manual extend: paid for ${batchId.slice(0, 8)}, but the size change did not finish: ${sizeProblem}`)

  // 200, not an error: the payment went through, and an error answer is read
  // as "nothing happened, try again".
  return {
    status: 200,
    body: {
      batchID: batchId,
      extended: true,
      resized: sizePending ? 'pending' : 'failed',
      message: sizePending
        ? 'The payment went through and the time was added. The new size is still being confirmed on the network — check the drive again in a few minutes before trying anything else.'
        : 'The payment went through and the time was added, but the size did not change. The drive now has more time instead. Nothing more was charged.',
    },
  }
}
