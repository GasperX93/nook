// Bee node API client — talks directly to the Bee node (default: localhost:1633)
// In dev the Vite proxy forwards /bee-api/* → localhost:1633/*

import { RedundancyLevel, Utils } from '@ethersphere/bee-js'

import { createTar } from '../utils/tar'
import type { FileEntry } from '../utils/directory'
import { useAppStore } from '../store/app'
import { api } from './client'

function useAppStoreApiKey(): string {
  return useAppStore.getState().apiKey ?? ''
}

export function getBeeUrl(): string {
  return import.meta.env.VITE_BEE_API_URL ?? 'http://localhost:1633'
}

/**
 * Where a LINK to Swarm content points (opened in a new tab, copied, shown).
 * Always Bee's own origin. In development `getBeeUrl()` is the relative
 * `/bee-api`, which is right for API calls but wrong for links: the content
 * would open on the dashboard's own origin (and a copied link would have no
 * host at all).
 */
export function swarmContentBase(beeUrl: string = getBeeUrl()): string {
  return /^https?:\/\//.test(beeUrl) ? beeUrl.replace(/\/+$/, '') : 'http://localhost:1633'
}

/** The link that opens a Swarm address in the browser. */
export function swarmContentUrl(reference: string, beeUrl?: string): string {
  return `${swarmContentBase(beeUrl)}/bzz/${reference}/`
}

async function xhrUpload(
  url: string,
  body: XMLHttpRequestBodyInit,
  headers: Record<string, string>,
  onProgress?: (pct: number) => void,
): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    xhr.responseType = 'json'

    if (onProgress) {
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100))
      }
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const result = xhr.response as UploadResult

        // ACT uploads return historyAddress as a response header, not in the body
        const actHistory = xhr.getResponseHeader('Swarm-Act-History-Address')

        if (actHistory) (result as ACTUploadResult).historyAddress = actHistory
        resolve(result)
      } else reject(new Error(`Upload failed: ${xhr.status}`))
    }
    xhr.onerror = () => reject(new Error('Upload failed'))
    xhr.send(body)
  })
}

/**
 * Bee upload-session tag (#92). Counters (all in chunks):
 * `split` = produced by the splitter, `seen` = already known to the network
 * (dedup), `sent`/`synced` = pushed / receipt-confirmed. For a deferred upload,
 * `(seen + synced) / split` is the true network-propagation progress — the XHR
 * progress bar only measures bytes reaching the LOCAL node.
 */
export interface UploadTag {
  uid: number
  split: number
  seen: number
  sent: number
  synced: number
}

/** Whether Bee is ready to push (via Nook's backend; false when unknown). */
async function beeIsReady(): Promise<boolean> {
  try {
    return (await api.getBeeReadiness()).ready
  } catch {
    return false
  }
}

/**
 * The steps before the network push — stamp check, countdown, local copy —
 * must pause while Bee is stopped or restarting, not count the outage as
 * waiting time or failed attempts (R8-3). Returns at once when Bee is ready;
 * otherwise polls readiness until it is, bounded by `maxMs` like the push
 * itself. `onWait` gets 'node' when the pause starts and 'resuming' when Bee
 * is back — the same states the push reports. Returns whether it waited.
 */
export async function waitWhileBeeDown(
  onWait?: (wait: 'node' | 'resuming') => void,
  opts: { pollMs?: number; maxMs?: number } = {},
): Promise<boolean> {
  const pollMs = opts.pollMs ?? 2000
  const maxMs = opts.maxMs ?? 15 * 60_000
  const since = Date.now()
  let waited = false

  while (!(await beeIsReady())) {
    if (!waited) {
      waited = true
      onWait?.('node')
    }

    if (Date.now() - since >= maxMs) {
      const mins = Math.round(maxMs / 60_000)
      throw new Error(`Your Bee node has been unavailable for ${mins} minutes. Start it and try again.`)
    }
    await new Promise(r => setTimeout(r, pollMs))
  }

  if (waited) onWait?.('resuming')

  return waited
}

/** What an upload's network push is waiting on (see waitForTagPropagation). */
export type TagWait = 'node' | 'resuming' | null

/**
 * Poll a tag until the upload is fully propagated (#92). swarm-cli's pattern:
 * poll every second, and RESET the patience counter whenever progress advances,
 * so slow networks don't time out spuriously — only genuine stalls do.
 * Resolves `{ complete: false }` on stall instead of throwing: the content is
 * safe on the local node and the background pusher keeps working; the caller
 * should proceed with a soft warning, not fail the upload.
 *
 * A Bee restart is NOT a stall (R5-13): while Bee is unreachable, or up but
 * not ready yet (re-syncing, pushing nothing), keep waiting — up to
 * `maxNotReadyMs` — instead of giving up after a minute and leaving the row
 * frozen until the 5-minute resume loop. Bee finishes the push by itself
 * after a restart (verified: tag 653 reached 100%), so the row should too.
 * `onWaiting` says what the wait is about, so the UI never claims "storing"
 * while nothing can move (R6-3, R7-1): 'node' = Bee is stopped or not ready
 * yet, 'resuming' = Bee is ready again but hasn't started pushing (it first
 * reconnects to peers and catches up — often a minute or two), null = pieces
 * are landing. While recovering, readiness is checked on every poll (a local
 * call) so the label doesn't flip back and forth.
 */
export async function waitForTagPropagation(
  uid: number,
  onProgress?: (pct: number) => void,
  opts: {
    pollMs?: number
    maxStalledPolls?: number
    maxNotReadyMs?: number
    onTag?: (tag: UploadTag) => void
    onWaiting?: (wait: TagWait) => void
  } = {},
): Promise<{ complete: boolean; tag: UploadTag | null }> {
  const pollMs = opts.pollMs ?? 1000
  const maxStalledPolls = opts.maxStalledPolls ?? 60
  const maxNotReadyMs = opts.maxNotReadyMs ?? 15 * 60_000
  let best = -1
  let stalled = 0
  let tag: UploadTag | null = null
  let notReadySince: number | null = null
  let wait: TagWait = null

  const setWait = (next: TagWait) => {
    if (next === wait) return
    wait = next
    opts.onWaiting?.(next)
  }
  const sleep = async (): Promise<void> => new Promise(r => setTimeout(r, pollMs))
  /** Waiting on Bee (down, warming up, reconnecting) isn't a stall — but it is bounded. */
  const withinBound = () => {
    notReadySince ??= Date.now()

    return Date.now() - notReadySince < maxNotReadyMs
  }

  while (stalled < maxStalledPolls) {
    try {
      tag = await beeRequest<UploadTag>(`/tags/${uid}`)
      opts.onTag?.(tag)
      const done = tag.seen + tag.synced

      if (tag.split > 0) {
        onProgress?.(Math.min(Math.round((done / tag.split) * 100), 100))

        if (done >= tag.split) return { complete: true, tag }
      }

      if (done > best) {
        best = done
        stalled = 0
        notReadySince = null
        setWait(null)
      } else if (wait !== null) {
        // Recovering from an outage: Bee answers but nothing moves until it
        // is ready AND has reconnected. Not a stall; say which of the two.
        if (!withinBound()) break
        setWait((await beeIsReady()) ? 'resuming' : 'node')
        stalled = 0
      } else {
        stalled++
      }
    } catch (error) {
      // Network error = Bee unreachable (stopped / restarting): not a stall —
      // and the no-progress streak from before the outage starts over, or a
      // slow push could give up seconds after Bee comes back.
      if (!(error instanceof TypeError)) stalled++
      else {
        if (!withinBound()) break
        setWait('node')
        stalled = 0
      }
    }

    // Before a no-progress streak runs out, check whether Bee is simply not
    // ready (just restarted, re-syncing) — that's not a stall either.
    if (stalled > 0 && stalled % 10 === 0 && !(await beeIsReady())) {
      if (!withinBound()) break
      setWait('node')
      stalled = 0
    }
    await sleep()
  }

  return { complete: false, tag }
}

/**
 * Confirm a reference is retrievable from the network, with patience (#93).
 * Direct uploads should pass quickly; a just-pushed ref can lag a few seconds.
 * Returns false after `attempts` failures — callers show a soft warning, they
 * don't fail the operation (the content may still propagate).
 */
export async function waitForRetrievable(
  reference: string,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? 3
  const delayMs = opts.delayMs ?? 4000

  for (let i = 0; i < attempts; i++) {
    try {
      if (await beeApi.checkRetrievable(reference)) return true
    } catch {
      // stewardship endpoint unavailable/timeout — retry
    }

    if (i < attempts - 1) await new Promise(r => setTimeout(r, delayMs))
  }

  return false
}

async function beeRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const url = `${getBeeUrl()}${path}`
  const response = await fetch(url, options)

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`Bee API ${path}: ${response.status} ${text}`)
  }

  const contentType = response.headers.get('content-type') ?? ''

  if (contentType.includes('application/json')) {
    return response.json() as Promise<T>
  }

  return response.text() as unknown as Promise<T>
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WalletInfo {
  bzzBalance: string // PLUR (1 BZZ = 1e16 PLUR)
  nativeTokenBalance: string // Wei  (1 xDAI = 1e18 Wei)
}

export interface NodeAddresses {
  overlay: string
  underlay: string[]
  ethereum: string // wallet address
  publicKey: string // secp256k1 public key (sharing key for ACT)
}

export interface Stamp {
  batchID: string
  utilization: number
  /** True fractional usage 0–1 (Bee ≥ 2.8.1). Prefer over the worst-case `utilization` bucket metric when present. */
  utilizationRatio?: number
  usable: boolean
  label: string
  depth: number
  amount: string
  bucketDepth: number
  blockNumber: number
  immutableFlag: boolean
  exists: boolean
  batchTTL: number // seconds remaining
}

export interface ChainState {
  block: number
  totalAmount: string
  currentPrice: string // PLUR per chunk per block
  /** Minimum batch validity in blocks enforced by the network (Bee ≥ 2.8.1). */
  minimumValidityBlocks?: number
}

/**
 * Effective fill ratio 0–1 for a stamp. Uses Bee 2.8.1's `utilizationRatio`
 * (true fractional usage) when the node provides it; falls back to the
 * worst-case bucket-fill estimate (`utilization / 2^(depth-bucketDepth)`) on
 * older nodes. The fallback is systematically pessimistic — that's why the
 * ratio is preferred.
 */
export function stampFillRatio(stamp: Stamp): number {
  if (typeof stamp.utilizationRatio === 'number') return Math.min(stamp.utilizationRatio, 1)
  const maxUtilization = 1 << (stamp.depth - stamp.bucketDepth)

  return maxUtilization > 0 ? Math.min(stamp.utilization / maxUtilization, 1) : 0
}

export interface UploadResult {
  reference: string // Swarm hash
}

export interface ACTUploadResult extends UploadResult {
  historyAddress: string // ACT history reference (returned when swarm-act: true)
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const BLOCKS_PER_MONTH = 518_400n // Gnosis chain ~5s blocks
const PLUR_PER_BZZ = 10n ** 16n
const WEI_PER_DAI = 10n ** 18n

/** Convert PLUR string to human-readable BZZ (4 decimals) */
export function plurToBzz(plur: string): string {
  const raw = BigInt(plur)
  const whole = raw / PLUR_PER_BZZ
  const frac = ((raw % PLUR_PER_BZZ) * 10_000n) / PLUR_PER_BZZ

  return `${whole}.${String(frac).padStart(4, '0')}`
}

/** Convert Wei string to human-readable xDAI (4 decimals) */
export function weiToDai(wei: string): string {
  const raw = BigInt(wei)
  const whole = raw / WEI_PER_DAI
  const frac = ((raw % WEI_PER_DAI) * 10_000n) / WEI_PER_DAI

  return `${whole}.${String(frac).padStart(4, '0')}`
}

/**
 * Usable size of a drive at this depth, in bytes — the Swarm docs "effective
 * volume" for plain uploads: what a batch stores with at most a 1-in-1000
 * chance that its fullest bucket fills up (no erasure coding). Since Bee 2.8.4
 * uploads to an encrypted drive are chunk-encrypted too (#5744), so those hold
 * somewhat less than this says (encrypted references are twice as long). Not
 * shown separately. Always pass BOTH
 * arguments: without them bee-js uses its default table, which is the
 * encrypted + medium-erasure one (e.g. 2.38 GB instead of 2.60 GB at depth 21).
 */
export function depthToBytes(depth: number): number {
  return Utils.getStampEffectiveBytes(depth, false, RedundancyLevel.OFF)
}

/** Bytes as a short size label, rounded DOWN so it never promises more than the drive holds. */
function formatSizeDown(bytes: number): string {
  const units: [number, string][] = [
    [1e12, 'TB'],
    [1e9, 'GB'],
    [1e6, 'MB'],
    [1e3, 'kB'],
  ]

  for (const [unit, name] of units) {
    if (bytes >= unit) {
      const value = bytes / unit
      const shown = value >= 100 ? Math.floor(value) : Math.floor(value * 10) / 10

      return `${shown} ${name}`
    }
  }

  return `${bytes} B`
}

/**
 * The size a drive is sold as: the preset label for Nook's own sizes, so the
 * list says "2.6 GB" for a drive bought as "2.6 GB"; the usable size for any
 * other depth (older drives show their true, usually larger, size).
 */
export function driveSizeLabel(depth: number): string {
  const preset = SIZE_PRESETS.find(p => p.depth === depth)

  if (preset) return preset.label

  return formatSizeDown(depthToBytes(depth))
}

/** Human-readable user-facing capacity for a given stamp depth (same as driveSizeLabel, R7-6). */
export function depthToCapacity(depth: number): string {
  return driveSizeLabel(depth)
}

/**
 * Calculate the stamp amount and estimated BZZ cost for a given
 * depth and duration, based on the current network price.
 */
export function calcStampCost(
  depth: number,
  months: number,
  currentPrice: string,
  minimumValidityBlocks?: number,
): { amount: string; bzzCost: string } {
  const price = BigInt(currentPrice)
  let durationBlocks = BigInt(months) * BLOCKS_PER_MONTH

  // Safety net (Bee ≥ 2.8.1): the network rejects batches below a minimum
  // validity — a purchase under the floor would waste BZZ. Auto-bump to the
  // minimum with a 5% margin for price drift between quote and buy; the
  // returned cost reflects the bump. Presets are far above the floor, so this
  // only ever fires on misconfiguration or extreme network changes.
  if (minimumValidityBlocks && minimumValidityBlocks > 0) {
    const floorBlocks = (BigInt(minimumValidityBlocks) * 105n) / 100n

    if (durationBlocks < floorBlocks) durationBlocks = floorBlocks
  }
  const amount = price * durationBlocks
  const totalChunks = 1n << BigInt(depth)
  const totalPlur = amount * totalChunks

  return {
    amount: amount.toString(),
    bzzCost: plurToBzz(totalPlur.toString()),
  }
}

/** Hash a human-readable name to a 32-byte topic hex for Swarm feeds (keccak256, matches swarm-cli) */
export async function topicFromString(name: string): Promise<string> {
  const { keccak256 } = await import('ethereum-cryptography/keccak')
  const data = new TextEncoder().encode(name)
  const hash = keccak256(data)

  return Array.from(hash)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

// ─── Storage plan presets ─────────────────────────────────────────────────────

// Each size is bought at the smallest depth whose usable size (depthToBytes)
// covers the label — the same rule as Beeport, Swarm Desktop and swarm-cli.
// No extra overbuy: the docs number already is the 1-in-1000 "fullest bucket
// full" point, and Bee only refuses writes a little after that.
export const SIZE_PRESETS = [
  { label: '110 MB', depth: 19 }, // usable 112.06 MB
  { label: '680 MB', depth: 20 }, // usable 687.62 MB
  { label: '2.6 GB', depth: 21 }, // usable 2.60 GB
  { label: '7.7 GB', depth: 22 }, // usable 7.73 GB
  { label: '20 GB', depth: 23 }, // usable 19.94 GB
] as const

export const DURATION_PRESETS = [
  { label: '1 month', months: 1 },
  { label: '3 months', months: 3 },
  { label: '6 months', months: 6 },
  { label: '1 year', months: 12 },
] as const

// ─── API calls ────────────────────────────────────────────────────────────────

export interface Topology {
  population: number
  connected: number
  depth: number
}

export interface ChequebookBalance {
  totalBalance: string
  availableBalance: string
}

export const beeApi = {
  getChequebookBalance: async () => beeRequest<ChequebookBalance>('/chequebook/balance'),
  health: async () => beeRequest<{ status: string; version?: string }>('/health'),
  // /readiness is 'ready' only once the node has warmed up and can push/retrieve
  // chunks — stricter than /health (which is 'ok' as soon as the API is up).
  readiness: async () => beeRequest<{ status: string }>('/readiness'),
  getWallet: async () => beeRequest<WalletInfo>('/wallet'),
  getAddresses: async () => beeRequest<NodeAddresses>('/addresses'),
  getStamps: async () => beeRequest<{ stamps: Stamp[] }>('/stamps'),
  getChainState: async () => beeRequest<ChainState>('/chainstate'),
  getTopology: async () => beeRequest<Topology>('/topology'),

  buyStamp: async (amount: string, depth: number, immutable = false) =>
    beeRequest<{ batchID: string }>(`/stamps/${amount}/${depth}`, {
      method: 'POST',
      headers: { immutable: String(immutable) },
    }),

  getStamp: async (id: string) => beeRequest<Stamp>(`/stamps/${id}`),

  /** Rename a drive — updates the batch label (local node metadata, no chain tx). Bee ≥ 2.8.1. */
  renameStamp: async (id: string, label: string) =>
    beeRequest<{ batchID: string }>(`/stamps/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    }),

  // Extending a drive (more time, more space) is NOT here: it goes through
  // Nook's server (`serverApi.extendDrive`), which records the payment and
  // refuses a size change on a deletable drive.

  /**
   * The batch as the chain has it (Bee's batchstore). Its depth can be larger
   * than `/stamps` shows: Bee 2.8.3 can lose a size change on restart.
   */
  getBatch: async (id: string) => beeRequest<{ batchID: string; depth: number; batchTTL: number }>(`/batches/${id}`),

  /** Create an upload-session tag (#92). Pass its uid to an upload to track network propagation. */
  createTag: async (): Promise<UploadTag> =>
    beeRequest<UploadTag>('/tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),

  getTag: async (uid: number): Promise<UploadTag> => beeRequest<UploadTag>(`/tags/${uid}`),

  /**
   * Re-push content to the network from this node's local store (#93 fix
   * action). Bee stewardship PUT traverses the reference and re-uploads every
   * chunk with a fresh stamp — the one-call cure when the network can't serve
   * content this node still holds.
   */
  reuploadToNetwork: async (reference: string, stampId: string): Promise<void> => {
    await beeRequest(`/stewardship/${reference}`, {
      method: 'PUT',
      headers: { 'swarm-postage-batch-id': stampId },
      signal: AbortSignal.timeout(120_000),
    })
  },

  /**
   * Is this reference retrievable from the NETWORK (#93)? One stewardship call —
   * Bee attempts an actual retrieval, so treat it as expensive: on-demand and
   * slow-cadence only, never in fast polls.
   */
  checkRetrievable: async (reference: string): Promise<boolean> => {
    const res = await beeRequest<{ isRetrievable: boolean }>(`/stewardship/${reference}`, {
      signal: AbortSignal.timeout(30_000),
    })

    return res.isRetrievable
  },

  uploadFileWithProgress: async (
    file: File,
    stampId: string,
    onProgress?: (pct: number) => void,
    deferred = true,
    tagUid?: number,
  ): Promise<UploadResult> =>
    xhrUpload(
      `${getBeeUrl()}/bzz`,
      file,
      {
        'swarm-postage-batch-id': stampId,
        'swarm-deferred-upload': deferred ? 'true' : 'false',
        'Content-Type': file.type || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${encodeURIComponent(file.name)}"`,
        ...(tagUid !== undefined ? { 'swarm-tag': String(tagUid) } : {}),
      },
      onProgress,
    ),

  uploadCollectionWithProgress: async (
    entries: FileEntry[],
    stampId: string,
    options?: { indexDocument?: string; errorDocument?: string; deferred?: boolean; tagUid?: number },
    onProgress?: (pct: number) => void,
  ): Promise<UploadResult> => {
    const tar = await createTar(entries)
    const deferred = options?.deferred !== false
    const headers: Record<string, string> = {
      'swarm-postage-batch-id': stampId,
      'swarm-deferred-upload': deferred ? 'true' : 'false',
      'swarm-collection': 'true',
      'Content-Type': 'application/x-tar',
    }

    if (options?.indexDocument) headers['swarm-index-document'] = options.indexDocument

    if (options?.errorDocument) headers['swarm-error-document'] = options.errorDocument

    if (options?.tagUid !== undefined) headers['swarm-tag'] = String(options.tagUid)

    return xhrUpload(`${getBeeUrl()}/bzz`, tar as XMLHttpRequestBodyInit, headers, onProgress)
  },

  /**
   * Classic (public) file download. Fetch-reader, not XHR (round-3b finding:
   * the legacy XHR path failed with a bare network error while fetch of the
   * SAME url from the SAME page succeeded — proven live in-console). Progress
   * comes from content-length; the per-read stall timeout keeps #105's
   * protection: Bee can hang mid-stream while chunks are still propagating.
   */
  downloadFile: async (hash: string, onProgress?: (pct: number) => void): Promise<Blob> => {
    // Trailing slash matters: /bzz/<ref> answers 308 → /bzz/<ref>/, and in dev
    // that Location escapes the /bee-api proxy prefix, so the browser lands on
    // the SPA fallback and "downloads" index.html instead of the file.
    const url = `${getBeeUrl()}/bzz/${hash.endsWith('/') ? hash : `${hash}/`}`
    // Never the browser's cache: a cached answer to a plain image request (a
    // thumbnail) has no CORS header and would block the download.
    const r = await fetch(url, { cache: 'no-store' })

    if (!r.ok) throw new Error(`Download failed: ${r.status}`)

    if (!r.body) return r.blob()
    const total = Number(r.headers.get('content-length') ?? 0)
    const reader = r.body.getReader()
    const chunks: BlobPart[] = []
    let received = 0

    for (;;) {
      // Stall guard (#105): 30s without a single byte = give up loudly
      // instead of a frozen percentage with no way to retry.
      const result = await Promise.race([
        reader.read(),
        new Promise<'stall'>(res => setTimeout(() => res('stall'), 30_000)),
      ])

      if (result === 'stall') {
        reader.cancel().catch(() => undefined)
        throw new Error('Download stalled — content may still be propagating. Try again in a moment.')
      }

      const { done, value } = result

      if (done) break
      chunks.push(value)
      received += value.byteLength

      if (total > 0) onProgress?.(Math.min(99, Math.round((received / total) * 100)))
    }

    onProgress?.(100)

    return new Blob(chunks, { type: r.headers.get('content-type') ?? undefined })
  },

  downloadBytes: async (hash: string): Promise<Blob> => {
    const r = await fetch(`${getBeeUrl()}/bytes/${hash}`)

    if (!r.ok) throw new Error(`Download failed: ${r.status}`)

    return r.blob()
  },

  uploadFile: async (file: File, stampId: string): Promise<UploadResult> => {
    return fetch(`${getBeeUrl()}/bzz`, {
      method: 'POST',
      headers: {
        'swarm-postage-batch-id': stampId,
        'swarm-deferred-upload': 'true',
        'Content-Type': file.type || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${encodeURIComponent(file.name)}"`,
      },
      body: file,
    }).then(async r => {
      if (!r.ok) throw new Error(`Upload failed: ${r.status}`)

      return r.json() as Promise<UploadResult>
    })
  },

  /**
   * Upload a folder or website as a tar collection.
   * For websites, pass indexDocument (e.g. "index.html") so Bee knows
   * what to serve at the root path.
   */
  uploadCollection: async (
    entries: FileEntry[],
    stampId: string,
    options?: { indexDocument?: string; errorDocument?: string },
  ): Promise<UploadResult> => {
    const tar = await createTar(entries)

    const headers: Record<string, string> = {
      'swarm-postage-batch-id': stampId,
      'swarm-deferred-upload': 'true',
      'swarm-collection': 'true',
      'Content-Type': 'application/x-tar',
    }

    if (options?.indexDocument) headers['swarm-index-document'] = options.indexDocument

    if (options?.errorDocument) headers['swarm-error-document'] = options.errorDocument

    const r = await fetch(`${getBeeUrl()}/bzz`, { method: 'POST', headers, body: tar as BodyInit })

    if (!r.ok) throw new Error(`Upload failed: ${r.status}`)

    return r.json() as Promise<UploadResult>
  },

  // ─── ACT (encrypted drives) ──────────────────────────────────────────────

  /** Upload a single file with ACT encryption */
  uploadFileWithACT: async (
    file: File,
    stampId: string,
    historyRef?: string,
    onProgress?: (pct: number) => void,
  ): Promise<ACTUploadResult> => {
    const headers: Record<string, string> = {
      'swarm-postage-batch-id': stampId,
      // Direct (non-deferred) upload: push chunks to the network's storer nodes
      // synchronously. A deferred upload stays on this (light) node's local
      // store, so a grantee on another node can't retrieve it → 404. Shared
      // content MUST be pushed to the network. Slower, but correct.
      'swarm-deferred-upload': 'false',
      'swarm-act': 'true',
      'Content-Type': file.type || 'application/octet-stream',
      'Content-Disposition': `inline; filename="${encodeURIComponent(file.name)}"`,
    }

    if (historyRef) headers['swarm-act-history-address'] = historyRef

    const result = await xhrUpload(`${getBeeUrl()}/bzz`, file, headers, onProgress)

    return result as ACTUploadResult
  },

  /** Upload a collection (folder/website) with ACT encryption */
  uploadCollectionWithACT: async (
    entries: FileEntry[],
    stampId: string,
    historyRef?: string,
    options?: { indexDocument?: string; errorDocument?: string },
    onProgress?: (pct: number) => void,
  ): Promise<ACTUploadResult> => {
    const tar = await createTar(entries)
    const headers: Record<string, string> = {
      'swarm-postage-batch-id': stampId,
      // Direct upload so shared chunks reach the network's storers (see uploadFileWithACT).
      'swarm-deferred-upload': 'false',
      'swarm-collection': 'true',
      'swarm-act': 'true',
      'Content-Type': 'application/x-tar',
    }

    if (historyRef) headers['swarm-act-history-address'] = historyRef

    if (options?.indexDocument) headers['swarm-index-document'] = options.indexDocument

    if (options?.errorDocument) headers['swarm-error-document'] = options.errorDocument

    const result = await xhrUpload(`${getBeeUrl()}/bzz`, tar as XMLHttpRequestBodyInit, headers, onProgress)

    return result as ACTUploadResult
  },

  /**
   * Download a file from an ACT-encrypted drive (proxied through Koa to
   * avoid CORS). The route streams with Content-Length (#18), so progress
   * here is real — read the body incrementally instead of one silent blob.
   */
  downloadFileWithACT: async (
    hash: string,
    actPublisher: string,
    historyRef: string,
    onProgress?: (pct: number) => void,
    /** One file inside an encrypted folder/website, by its path. */
    path?: string,
  ): Promise<Blob> => {
    const params = new URLSearchParams({ publisher: actPublisher, history: historyRef })

    if (path) params.set('path', path)
    const r = await fetch(`/act/download/${hash}?${params}`, {
      headers: { Authorization: useAppStoreApiKey() },
    })

    if (!r.ok) throw new Error(`ACT download failed: ${r.status}`)

    if (!r.body) return r.blob()
    const total = Number(r.headers.get('content-length') ?? 0)
    const reader = r.body.getReader()
    const chunks: BlobPart[] = []
    let received = 0

    for (;;) {
      const { done, value } = await reader.read()

      if (done) break
      chunks.push(value)
      received += value.byteLength

      if (total > 0) onProgress?.(Math.min(99, Math.round((received / total) * 100)))
    }

    onProgress?.(100)

    return new Blob(chunks, { type: r.headers.get('content-type') ?? undefined })
  },
}
