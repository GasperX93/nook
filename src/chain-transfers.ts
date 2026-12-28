import { fetchWithTimeout } from './fetch-timeout'
import { nookRpcUrl } from './rpc'

/**
 * xBZZ transfers of one wallet, read from the chain's own logs. The second
 * source for wallet activity, used when the block explorer does not answer.
 *
 * Kept small on purpose: public RPCs cap how many blocks one log query may
 * span and how often they are asked. So it reads backwards from the newest
 * block in windows, halves the window when the RPC refuses it, and stops at
 * a fixed number of requests or at the look-back limit, whichever is first.
 * What it could not reach is simply not shown.
 *
 * Only xBZZ: a plain xDAI transfer leaves no log, so it cannot be found this
 * way (the caller says so in its notice).
 */

/** One JSON-RPC call; throws when the RPC refuses or cannot be reached. */
export type RpcCall = (method: string, params: unknown[]) => Promise<unknown>

export interface ChainTransfer {
  hash: string
  blockNumber: number
  /** Unix ms. Exact for the newest transfers, worked out from the block number for the rest (see `exactTime`). */
  at: number
  /** False when `at` is an estimate (5 s a block from the newest block). */
  exactTime: boolean
  direction: 'in' | 'out'
  /** Lowercased */
  counterparty: string
  value: bigint
}

/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

export const CHAIN_LOOKBACK_BLOCKS = 518_400 // about 30 days at 5 s a block
export const CHAIN_FIRST_WINDOW = 200_000
export const CHAIN_MIN_WINDOW = 2_000
/** Log queries in one read (each window takes two: money out, money in). */
export const CHAIN_MAX_LOG_REQUESTS = 12
/** Blocks whose real timestamp is fetched; older transfers get an estimate. */
export const CHAIN_EXACT_TIMES = 15
const BLOCK_MS = 5_000

interface RawLog {
  transactionHash?: string
  blockNumber?: string
  topics?: string[]
  data?: string
  removed?: boolean
  logIndex?: string
}

function topicFor(address: string): string {
  return `0x${address.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`
}

function addressOf(topic: string | undefined): string {
  return topic ? `0x${topic.slice(-40)}`.toLowerCase() : ''
}

function hex(n: number): string {
  return `0x${n.toString(16)}`
}

export async function readBzzTransfers(
  wallet: string,
  token: string,
  rpc: RpcCall = realRpc,
  now = Date.now(),
): Promise<ChainTransfer[]> {
  const latest = Number.parseInt(String(await rpc('eth_blockNumber', [])), 16)

  if (!Number.isFinite(latest) || latest <= 0) throw new Error('the RPC gave no block number')

  const me = topicFor(wallet)
  const oldest = Math.max(0, latest - CHAIN_LOOKBACK_BLOCKS)
  const found = new Map<string, ChainTransfer>()
  let requests = 0
  let window = CHAIN_FIRST_WINDOW
  let to = latest
  let anyWindowRead = false

  const logs = async (from: number, upTo: number, topics: (string | null)[]): Promise<RawLog[]> => {
    requests++
    const result = await rpc('eth_getLogs', [{ address: token, fromBlock: hex(from), toBlock: hex(upTo), topics }])

    if (!Array.isArray(result)) throw new Error('the RPC gave no list of logs')

    return result as RawLog[]
  }

  while (to > oldest && requests + 2 <= CHAIN_MAX_LOG_REQUESTS) {
    const from = Math.max(oldest, to - window + 1)
    let sent: RawLog[]
    let received: RawLog[]

    try {
      sent = await logs(from, to, [TRANSFER_TOPIC, me])
      received = await logs(from, to, [TRANSFER_TOPIC, null, me])
    } catch (error) {
      // Refused (too many blocks, too many results, throttled): a smaller
      // window, same end. Below the smallest one, give up on going further.
      if (window <= CHAIN_MIN_WINDOW) {
        if (!anyWindowRead) throw error
        break
      }
      window = Math.max(CHAIN_MIN_WINDOW, Math.floor(window / 2))
      continue
    }
    anyWindowRead = true

    for (const [direction, list] of [
      ['out', sent],
      ['in', received],
    ] as const) {
      for (const log of list) {
        if (log.removed || !log.transactionHash || !log.blockNumber || !log.topics || log.topics.length < 3) continue
        const blockNumber = Number.parseInt(log.blockNumber, 16)
        let value: bigint

        try {
          value = BigInt(log.data && log.data !== '0x' ? log.data : '0x0')
        } catch {
          continue
        }
        // A transfer to oneself shows in both lists: keep it once, as "out".
        // By the log's own place in the block when the RPC gives it, so two
        // equal transfers in one transaction stay two.
        const key = log.logIndex
          ? `${log.transactionHash}:${log.logIndex}`
          : `${log.transactionHash}:${log.topics[1]}:${log.topics[2]}:${log.data}`

        if (found.has(key)) continue
        found.set(key, {
          hash: log.transactionHash,
          blockNumber,
          at: now - (latest - blockNumber) * BLOCK_MS,
          exactTime: false,
          direction,
          counterparty: addressOf(direction === 'out' ? log.topics[2] : log.topics[1]),
          value,
        })
      }
    }
    to = from - 1
  }

  if (!anyWindowRead) throw new Error('no log query was answered')

  const transfers = Array.from(found.values()).sort((a, b) => b.blockNumber - a.blockNumber)

  // Real timestamps for the newest ones — labels are matched by time. The
  // rest keep the estimate; a block that cannot be read keeps it too.
  const blocks = Array.from(new Set(transfers.map(t => t.blockNumber))).slice(0, CHAIN_EXACT_TIMES)
  const times = new Map<number, number>()

  await Promise.all(
    blocks.map(async blockNumber => {
      try {
        const block = (await rpc('eth_getBlockByNumber', [hex(blockNumber), false])) as { timestamp?: string } | null
        const seconds = Number.parseInt(String(block?.timestamp), 16)

        if (Number.isFinite(seconds) && seconds > 0) times.set(blockNumber, seconds * 1000)
      } catch {
        // keeps the estimate
      }
    }),
  )

  for (const t of transfers) {
    const exact = times.get(t.blockNumber)

    if (exact !== undefined) {
      t.at = exact
      t.exactTime = true
    }
  }

  return transfers
}

const realRpc: RpcCall = async (method, params) => {
  const res = await fetchWithTimeout(
    nookRpcUrl(),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    20_000,
  )

  if (!res.ok) throw new Error(`RPC ${method}: ${res.status}`)
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } }

  if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? 'error'}`)

  return body.result
}
