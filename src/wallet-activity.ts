import { readFileSync } from 'fs'
import { join } from 'path'

import { ethers } from 'ethers'

import { readConfigYaml } from './config'
import { fetchWithTimeout } from './fetch-timeout'
import { logger } from './logger'
import { loadNotifications } from './notifications'
import { getPath } from './path'
import { loadPurchases } from './purchases'
import { NOTIFY_REGISTRY_ADDRESS } from './blockchain'
import { readBzzTransfers, type RpcCall } from './chain-transfers'

/**
 * Wallet activity (#139) — the audit surface for a wallet that Nook spends
 * from automatically (#129).
 *
 * Served from the Koa side rather than fetched by the browser: no CORS
 * exposure, one polite (cached) consumer of the public explorer API, and the
 * labels get merged where the records live — Nook's own event ledger. The
 * labeling rule is deliberate: only label what we KNOW (our ledger events,
 * the postage contract); everything else stays honest-raw with an explorer
 * link. Guessing purposes for arbitrary txs is where audit surfaces start
 * lying.
 *
 * Degraded mode: when the explorer is unreachable, return ledger-derived
 * rows (no tx hashes) plus a flag — the wallet-level explorer link in the UI
 * always works.
 */

const EXPLORER_API = 'https://gnosisscan.io/api/v2'

/** Swarm postage contract on Gnosis — every drive purchase/extension pays it. */
const POSTAGE_CONTRACT = '0x45a1502382541cd610cc9068e88727426b696293'

export interface ActivityRow {
  /** Absent in degraded (ledger-only) mode. */
  hash?: string
  /** Unix ms */
  at: number
  direction: 'in' | 'out'
  asset: 'xBZZ' | 'xDAI'
  /** Display amount, already formatted */
  amount: string
  /** Lowercased counterparty address (absent in ledger-only rows) */
  counterparty?: string
  /** Set only when Nook KNOWS what the tx was */
  label?: string
}

export interface WalletActivity {
  rows: ActivityRow[]
  /** True when the explorer API was unreachable: the rows are not the full history. */
  degraded: boolean
  /**
   * Where the rows come from. `chain`: xBZZ transfers read from the chain's
   * logs (no plain xDAI transfers, limited look-back). `ledger`: only what
   * Nook itself recorded.
   */
  source: 'explorer' | 'chain' | 'ledger'
}

const BZZ_DECIMALS = BigInt('10000000000000000')
const DAI_DECIMALS = BigInt('1000000000000000000')

/** Ping fees are tiny (~1e-12 xDAI): never render them as a misleading 0.0000. */
function formatFee(wei: bigint): string {
  const shown = formatUnits(wei, DAI_DECIMALS)

  return wei > BigInt(0) && shown === '0.0000' ? '< 0.0001' : shown
}

function formatUnits(value: bigint, divisor: bigint): string {
  return (Number((value * BigInt(10000)) / divisor) / 10_000).toFixed(4)
}

/** The node wallet's address; null while Bee has not written `swarm.key` yet (or it cannot be read). */
function readNodeWalletAddress(): string | null {
  try {
    const swarmKey = JSON.parse(readFileSync(getPath(join('data-dir', 'keys', 'swarm.key')), 'utf-8')) as {
      address?: unknown
    }

    return typeof swarmKey.address === 'string' ? `0x${swarmKey.address}`.toLowerCase() : null
  } catch {
    return null
  }
}

/** The xBZZ token on Gnosis. A token's name is free text — anyone can deploy another "BZZ". */
const BZZ_TOKEN_ADDRESS = '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da'

/**
 * Is this transfer one of xBZZ? Decided by the token's contract address when
 * the explorer gives one (Blockscout v2 calls it `address_hash` or `address`,
 * by version); only an answer without any address falls back to the symbol.
 */
export function isBzzTransfer(token: ExplorerTransfer['token'] | undefined): boolean {
  if (!token) return false
  const address = token.address_hash ?? token.address

  if (typeof address === 'string' && address) return address.toLowerCase() === BZZ_TOKEN_ADDRESS

  return token.symbol === 'BZZ'
}

// ─── Ledger labels ───────────────────────────────────────────────────────────
// Our own events carry the exact PLUR amounts they moved; an on-chain BZZ
// transfer matching one of them by amount within the event's time vicinity is
// that event. Amount-exact + ±1h window keeps false positives implausible.

interface LedgerEntry {
  amountPlur: bigint
  at: number
  label: string
}

/**
 * xBZZ moved from the wallet into the node's chequebook, which pays other
 * nodes for bandwidth (off-chain cheques — those never touch the wallet).
 */
const BANDWIDTH_DEPOSIT = 'Bandwidth deposit'

function ledgerEntries(): LedgerEntry[] {
  const entries: LedgerEntry[] = []

  for (const n of loadNotifications()) {
    const plur = n.data?.amountPlur

    if (typeof plur !== 'string') continue

    if (n.type === 'charge-executed') {
      const name = typeof n.data?.driveLabel === 'string' && n.data.driveLabel ? ` · ${n.data.driveLabel}` : ''

      entries.push({ amountPlur: BigInt(plur), at: n.createdAt, label: `Automatic drive extension${name}` })
    } else if (n.type === 'chequebook-funded') {
      entries.push({ amountPlur: BigInt(plur), at: n.createdAt, label: BANDWIDTH_DEPOSIT })
    }
  }

  // Nook's own drive purchases/extensions (buy-stamp, reclaimable create,
  // manual topups observed at the proxy) — exact amounts, drive names.
  for (const p of loadPurchases()) {
    const name = p.label ? ` · ${p.label}` : ''

    entries.push({
      amountPlur: BigInt(p.amountPlur),
      at: p.at,
      label: p.kind === 'create' ? `New drive${name}` : `Drive extension${name}`,
    })
  }

  return entries
}

function labelFor(
  row: { direction: string; counterparty?: string; at: number },
  valuePlur: bigint,
  ledger: LedgerEntry[],
  chainOp: ChainStampOp | undefined,
  names: Map<string, string>,
): string | undefined {
  if (row.direction !== 'out') return undefined

  // Most specific first: Nook's own ledger, then the chain-decoded call
  // (names history the ledger predates), then the bare contract match.
  const match = ledger.find(e => e.amountPlur === valuePlur && Math.abs(e.at - row.at) < 60 * 60_000)

  if (match) return match.label

  if (chainOp) {
    const name = names.get(chainOp.batchId)

    return (chainOp.kind === 'create' ? 'New drive' : 'Drive extension') + (name ? ` · ${name}` : '')
  }

  if (row.counterparty === POSTAGE_CONTRACT) return 'Drive purchase or extension'

  return undefined
}

/**
 * The node's own chequebook contract. Every deposit into it is bandwidth
 * money — including the ones Nook's ledger never saw (Bee's first deposit
 * when it deploys the chequebook, manual ones), which the amount+time match
 * alone left unlabeled.
 */
async function chequebookAddress(beeFetch: ActivityFetch): Promise<string | null> {
  try {
    const res = await beeFetch('http://127.0.0.1:1633/chequebook/address')

    if (!res.ok) return null
    const body = (await res.json()) as { chequebookAddress?: string }

    return body.chequebookAddress ? body.chequebookAddress.toLowerCase() : null
  } catch {
    return null
  }
}

// ─── Chain-decoded labels (history) ──────────────────────────────────────────
// The explorer's transaction list includes the decoded method + parameters of
// every postage-contract call, so payments from BEFORE the purchases ledger
// existed can still be labeled — and named, when the batch is still on this
// node. Verified live against the real wallet: topUp carries `_batchId`
// directly; createBatch's id is keccak256(abi.encode(_owner, _nonce)) (the
// contract uses abi.encode, NOT encodePacked — encodePacked matched 0/18).

interface DecodedParam {
  name: string
  value: string
}

interface ChainStampOp {
  kind: 'create' | 'topup'
  /** Lowercased hex, no 0x prefix — matches Bee's /stamps batchID format. */
  batchId: string
}

function deriveBatchId(owner: string, nonce: string): string {
  return ethers.utils
    .keccak256(ethers.utils.defaultAbiCoder.encode(['address', 'bytes32'], [owner, nonce]))
    .slice(2)
    .toLowerCase()
}

function chainStampOps(txs: ExplorerTx[]): Map<string, ChainStampOp> {
  const ops = new Map<string, ChainStampOp>()

  for (const t of txs) {
    try {
      const params: Record<string, string> = {}

      for (const p of t.decoded_input?.parameters ?? []) params[p.name] = p.value

      if (t.method === 'createBatch' && params._owner && params._nonce) {
        ops.set(t.hash, { kind: 'create', batchId: deriveBatchId(params._owner, params._nonce) })
      } else if (t.method === 'topUp' && params._batchId) {
        ops.set(t.hash, { kind: 'topup', batchId: params._batchId.replace(/^0x/, '').toLowerCase() })
      }
    } catch {
      // Malformed decode — the row keeps its generic label.
    }
  }

  return ops
}

/** batchID → label for batches still on this node. Empty map on any failure. */
async function stampNames(beeFetch: ActivityFetch): Promise<Map<string, string>> {
  try {
    const res = await beeFetch('http://127.0.0.1:1633/stamps')

    if (!res.ok) throw new Error(`stamps ${res.status}`)
    const body = (await res.json()) as { stamps?: { batchID: string; label?: string }[] }
    const names = new Map<string, string>()

    for (const s of body.stamps ?? []) {
      if (s.label) names.set(s.batchID.toLowerCase(), s.label)
    }

    return names
  } catch (error) {
    logger.info(`wallet-activity: stamp names unavailable (${error})`)

    return new Map()
  }
}

// ─── Explorer fetch (cached) ─────────────────────────────────────────────────

interface ExplorerTx {
  hash: string
  timestamp: string
  value: string
  from: { hash: string }
  to: { hash: string } | null
  method?: string | null
  decoded_input?: { parameters?: DecodedParam[] } | null
  /** Gas actually paid, in wei (explorer v2 `fee: { type: 'actual', value }`) */
  fee?: { value?: string } | null
}

interface ExplorerTransfer {
  transaction_hash?: string
  tx_hash?: string
  timestamp: string
  total: { value: string }
  token: { symbol: string; address_hash?: string; address?: string }
  from: { hash: string }
  to: { hash: string } | null
}

let cache: { at: number; data: WalletActivity } | null = null

const CACHE_MS = 60_000

export type ActivityFetch = (url: string) => Promise<Response>

const realFetch: ActivityFetch = async url => fetchWithTimeout(url, { redirect: 'follow' }, 15_000)

const realBeeFetch: ActivityFetch = async url => {
  const password = readConfigYaml().password as string | undefined

  return fetchWithTimeout(url, password ? { headers: { Authorization: `Bearer ${password}` } } : {}, 10_000)
}

export async function getWalletActivity(
  fetchFn: ActivityFetch = realFetch,
  beeFetch: ActivityFetch = realBeeFetch,
  opts: { fresh?: boolean; rpc?: RpcCall } = {},
): Promise<WalletActivity> {
  // `fresh`: the UI just moved funds and is waiting for the tx to show up
  // (R7-4) — skip the minute-long cache for these few follow-up reads.
  if (!opts.fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.data

  const address = readNodeWalletAddress()
  const ledger = ledgerEntries()

  try {
    if (!address) throw new Error('the node wallet has no address yet')

    const [txRes, transferRes] = await Promise.all([
      fetchFn(`${EXPLORER_API}/addresses/${address}/transactions`),
      fetchFn(`${EXPLORER_API}/addresses/${address}/token-transfers`),
    ])

    if (!txRes.ok || !transferRes.ok) throw new Error(`explorer ${txRes.status}/${transferRes.status}`)
    const txs = ((await txRes.json()) as { items?: ExplorerTx[] }).items ?? []
    const transfers = ((await transferRes.json()) as { items?: ExplorerTransfer[] }).items ?? []

    // Chain-decoded stamp calls; name lookup only when there's something to name.
    const ops = chainStampOps(txs)
    const names = ops.size > 0 ? await stampNames(beeFetch) : new Map<string, string>()

    const rows: ActivityRow[] = []

    for (const t of transfers) {
      if (!isBzzTransfer(t.token)) continue
      const value = BigInt(t.total.value)
      const at = Date.parse(t.timestamp)
      const direction = t.from.hash.toLowerCase() === address ? 'out' : 'in'
      const counterparty = (direction === 'out' ? (t.to?.hash ?? '') : t.from.hash).toLowerCase()
      const row: ActivityRow = {
        hash: t.transaction_hash ?? t.tx_hash,
        at,
        direction,
        asset: 'xBZZ',
        amount: formatUnits(value, BZZ_DECIMALS),
        counterparty,
      }

      row.label = labelFor(row, value, ledger, row.hash ? ops.get(row.hash) : undefined, names)
      rows.push(row)
    }

    // Deposits into the node’s chequebook that the ledger didn’t label —
    // bandwidth money from any source. Looked up only when there’s one to label.
    const unlabeledOut = rows.filter(r => r.direction === 'out' && r.asset === 'xBZZ' && !r.label)
    const chequebook = unlabeledOut.length > 0 ? await chequebookAddress(beeFetch) : null

    for (const r of unlabeledOut) {
      if (chequebook && r.counterparty === chequebook) r.label = BANDWIDTH_DEPOSIT
    }

    // Native xDAI movements. Zero-value txs are the wrappers of token
    // operations — skip them; the token row above tells the story.
    const tokenHashes = new Set(rows.map(r => r.hash))

    for (const t of txs) {
      const value = BigInt(t.value || '0')

      // First-contact pings (R4-4) move no xDAI — they cost only gas, paid by
      // the node wallet via /notify-ping. The registry is a contract Nook
      // KNOWS, so the row gets an honest label and the fee as its amount.
      if (
        value === BigInt(0) &&
        t.from.hash.toLowerCase() === address &&
        t.to?.hash.toLowerCase() === NOTIFY_REGISTRY_ADDRESS.toLowerCase()
      ) {
        rows.push({
          hash: t.hash,
          at: Date.parse(t.timestamp),
          direction: 'out',
          asset: 'xDAI',
          amount: formatFee(BigInt(t.fee?.value || '0')),
          counterparty: NOTIFY_REGISTRY_ADDRESS.toLowerCase(),
          label: 'Contact notification (Gnosis)',
        })
        continue
      }

      if (value === BigInt(0) || tokenHashes.has(t.hash)) continue
      const direction = t.from.hash.toLowerCase() === address ? 'out' : 'in'

      rows.push({
        hash: t.hash,
        at: Date.parse(t.timestamp),
        direction,
        asset: 'xDAI',
        amount: formatUnits(value, DAI_DECIMALS),
        counterparty: (direction === 'out' ? (t.to?.hash ?? '') : t.from.hash).toLowerCase(),
      })
    }

    rows.sort((a, b) => b.at - a.at)
    const data: WalletActivity = { rows: rows.slice(0, 50), degraded: false, source: 'explorer' }

    cache = { at: Date.now(), data }

    return data
  } catch (error) {
    // Second source: the chain itself, for xBZZ. Kept for a few minutes — it
    // costs a dozen RPC requests, and the dashboard asks every few seconds
    // after funds move.
    // A chain read that failed is not tried again for a few minutes either:
    // each try is up to a dozen requests through the relay Bee also uses.
    if (address && !(chainFailedAt !== null && Date.now() - chainFailedAt < CHAIN_CACHE_MS)) {
      const keepMs = opts.fresh ? CHAIN_FRESH_MS : CHAIN_CACHE_MS

      if (chainCache && chainCache.address === address && Date.now() - chainCache.at < keepMs) return chainCache.data

      try {
        const data = await chainActivity(address, ledger, beeFetch, opts.rpc)

        if (!chainLogged) {
          logger.info(`wallet-activity: no explorer data (${error}) — serving xBZZ transfers from the chain`)
        }
        chainLogged = true
        ledgerLogged = false
        chainCache = { at: Date.now(), address, data }
        chainFailedAt = null

        return data
      } catch (chainError) {
        if (!ledgerLogged) {
          logger.info(
            `wallet-activity: no explorer data (${error}), none from the chain (${chainError}) — serving ledger-only`,
          )
        }
        ledgerLogged = true
        chainLogged = false
        chainFailedAt = Date.now()
      }
    }

    // Ledger-only fallback: what Nook itself recorded, no hashes.
    const rows: ActivityRow[] = ledger
      .map(e => ({
        at: e.at,
        direction: 'out' as const,
        asset: 'xBZZ' as const,
        amount: formatUnits(e.amountPlur, BZZ_DECIMALS),
        label: e.label,
      }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 50)

    return { rows, degraded: true, source: 'ledger' }
  }
}

// ─── Second source: the chain's logs ─────────────────────────────────────────

const CHAIN_CACHE_MS = 5 * 60_000
/** Right after funds moved the dashboard asks for fresh data several times: still not more often than this. */
const CHAIN_FRESH_MS = 30_000

let chainCache: { at: number; address: string; data: WalletActivity } | null = null
// Said once per change of source, not on every request.
let chainLogged = false
let ledgerLogged = false
let chainFailedAt: number | null = null

async function chainActivity(
  address: string,
  ledger: LedgerEntry[],
  beeFetch: ActivityFetch,
  rpc?: RpcCall,
): Promise<WalletActivity> {
  const transfers = await readBzzTransfers(address, BZZ_TOKEN_ADDRESS, rpc)
  const rows: ActivityRow[] = transfers.slice(0, 50).map(t => {
    const row: ActivityRow = {
      hash: t.hash,
      at: t.at,
      direction: t.direction,
      asset: 'xBZZ',
      amount: formatUnits(t.value, BZZ_DECIMALS),
      counterparty: t.counterparty,
    }

    row.label = labelFor(row, t.value, ledger, undefined, new Map())

    return row
  })
  const unlabeledOut = rows.filter(r => r.direction === 'out' && !r.label)
  const chequebook = unlabeledOut.length > 0 ? await chequebookAddress(beeFetch) : null

  for (const r of unlabeledOut) {
    if (chequebook && r.counterparty === chequebook) r.label = BANDWIDTH_DEPOSIT
  }

  return { rows, degraded: true, source: 'chain' }
}

/** Test seam — the cache would otherwise leak between specs. */
export function resetActivityCacheForTests(): void {
  cache = null
  chainCache = null
  chainFailedAt = null
  chainLogged = false
  ledgerLogged = false
}
