import Wallet from 'ethereumjs-wallet'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { mkdtemp, readFile } from 'fs/promises'
import { tmpdir } from 'os'
import { pipeline } from 'stream/promises'
import * as path from 'path'
import { randomUUID } from 'crypto'

import { readWalletPasswordOrThrow } from './config'
import { logger } from './logger'
import { getPath } from './path'
import { listReclaimableBatches, ReclaimableBatch, unregisterReclaimableBatch } from './reclaimable-registry'

// Node's own hex conversion: cafe-utility used to arrive with bee-js 13 and is
// not a dependency of Nook.
function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex.replace(/^0x/, ''), 'hex'))
}

function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex')
}

// The reclaimable-drive engine (#99): uploads through etherchunk (formerly
// swarm-fs), which stamps chunks client-side and tracks the (bucket, slot)
// each chunk occupies, so deleting a file frees its slots and future uploads
// reuse them. Design notes live in spindle (reclaimable-drive-design-
// 2026-07-15.md); the spike that validated all of this is
// swarm-fs-spike-2026-07-15.md.

// ─── etherchunk module loading ───────────────────────────────────────────────
// etherchunk is ESM-only ("type": "module"). Our build targets CommonJS, where
// tsc rewrites `import()` into `require()` — which cannot load ESM. Routing
// through new Function keeps a genuine dynamic import in the emitted code.
// NOTE: never import 'etherchunk' (dist/index.js) — that is the CLI and runs
// main() on import. The library surface is dist/commands.js.

interface EtherchunkFileRow {
  path: string
  rootHash: Uint8Array
  kind: string
  chunkCount: number
  redundancyLevel: number
  uploadDate?: number
}

interface EtherchunkStats {
  totalSlots: number
  occupiedSlots: number
  freeSlots: number
  slotsPerBucket: number
  mostUtilizedBucket: number
  mostUtilizedCount: number
}

interface EtherchunkModule {
  upload(opts: {
    signer: bigint
    batchId: Uint8Array
    batchDepth: number
    uploadUrl: string
    stateDir: string
    path: string
    encrypt?: boolean
    parallelism?: number
    fetchFn?: typeof fetch
    onProgress?: (file: string, chunks: number) => void
  }): Promise<Uint8Array>
  deleteFile(opts: { batchId: Uint8Array; batchDepth: number; stateDir: string; rootHash: Uint8Array }): Promise<void>
  list(opts: { batchId: Uint8Array; stateDir: string }): EtherchunkFileRow[]
  status(opts: { batchId: Uint8Array; batchDepth: number; stateDir: string }): EtherchunkStats
}

const dynamicImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<EtherchunkModule>

let etherchunkModule: Promise<EtherchunkModule> | null = null

async function loadEtherchunk(): Promise<EtherchunkModule> {
  if (!etherchunkModule) {
    etherchunkModule = dynamicImport('etherchunk/dist/commands.js')
  }

  return etherchunkModule
}

// Test hook: jest's CJS sandbox cannot dynamic-import ESM, so specs inject a fake.
export function setEtherchunkModuleForTests(module: EtherchunkModule | null): void {
  etherchunkModule = module ? Promise.resolve(module) : null
}

// ─── State locations ─────────────────────────────────────────────────────────
// The slot ledger lives in Nook's data dir (not ~/.swarmfs) so it travels with
// app-data backups and is covered by the same durability story as everything
// else. File names must match etherchunk's getPaths() convention.

export function reclaimableStateDir(): string {
  const dir = getPath('etherchunk')
  const legacyDir = getPath('swarmfs')

  // One-time migration: the library was renamed swarm-fs → etherchunk and its
  // ledger file prefix changed with it. If existing ledgers were left behind
  // under the old names, etherchunk would start from an all-free bitmap and
  // re-issue occupied slots — silent data loss. Move everything forward.
  if (!existsSync(dir) && existsSync(legacyDir)) {
    renameSync(legacyDir, dir)
  }
  mkdirSync(dir, { recursive: true })

  for (const item of readdirSync(dir)) {
    if (item.startsWith('swarmfs-')) {
      const target = path.join(dir, item.replace(/^swarmfs-/, 'etherchunk-'))

      if (!existsSync(target)) {
        renameSync(path.join(dir, item), target)
      }
    }
  }

  return dir
}

function ledgerPaths(batchId: string): { free: string; db: string } {
  const prefix = path.join(reclaimableStateDir(), `etherchunk-${batchId.slice(0, 8)}`)

  return { free: `${prefix}.free`, db: `${prefix}.db` }
}

// ─── Ledger rebuild ──────────────────────────────────────────────────────────
// The SQLite db stores every file's (bucket, slot) pairs, so the .free bitmap
// is fully derivable from it. If the bitmap is missing while the db has rows,
// etherchunk would silently start from an all-free bitmap and re-issue occupied
// slots — exactly the duplicate-stamp data loss the spike demonstrated. Rebuild
// before every mutation instead. Layout must match etherchunk 1.0.0 (formerly
// swarm-fs 1.3.2, where the sub-byte layout landed): a flat
// bitmap addressed by global bit index `bucket * slotsPerBucket + slot`,
// LSB-first within each byte.

export function rebuildFreeBitmapIfMissing(batchId: string, depth: number): boolean {
  const { free, db } = ledgerPaths(batchId)

  if (existsSync(free) || !existsSync(db)) {
    return false
  }

  logger.error(`reclaimable ledger bitmap missing for batch ${batchId.slice(0, 8)} — rebuilding from SQLite`)
  // Lazy require: better-sqlite3 is a native module and only needed on this
  // recovery path. CJS require works (it ships CommonJS).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3')
  const database = new Database(db, { readonly: true })
  const slotsPerBucket = 1 << (depth - 16)
  const bitmap = Buffer.alloc((65536 * slotsPerBucket) / 8)

  try {
    const rows = database.prepare('SELECT chunks FROM files').all() as { chunks: Buffer }[]

    for (const row of rows) {
      for (let i = 0; i + 4 <= row.chunks.length; i += 4) {
        const bucket = row.chunks.readUInt16BE(i)
        const slot = row.chunks.readUInt16BE(i + 2)
        const bitIndex = bucket * slotsPerBucket + slot
        bitmap[bitIndex >>> 3] |= 1 << (bitIndex & 7)
      }
    }
  } finally {
    database.close()
  }
  writeFileSync(free, bitmap)

  return true
}

// ─── Direct upload ───────────────────────────────────────────────────────────
// etherchunk alone sends deferred uploads: Bee 201s into an upload store that is
// invisible to retrieval, and "uploaded" means nothing yet (the #86 trap, re-
// confirmed in the spike). Injecting this fetchFn makes every chunk POST wait
// for a pushsync receipt — progress counts are then network-confirmed. The
// timeout is raised from etherchunk's 30s: receipts usually land in well under a
// second, but a congested light node should soften, not fail.

export function buildDirectFetch(fetchFn: typeof fetch = fetch): typeof fetch {
  return async (url, init) =>
    fetchFn(url, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), 'swarm-deferred-upload': 'false' },
      signal: AbortSignal.timeout(120_000),
    })
}

// ─── Per-batch serialization ─────────────────────────────────────────────────
// The bitmap + SQLite pair is not safe under concurrent mutation. Every
// upload/delete for a batch runs through this queue (same pattern as the
// messaging send queue).

const batchQueues = new Map<string, Promise<unknown>>()

async function enqueue<T>(batchId: string, task: () => Promise<T>): Promise<T> {
  const tail = batchQueues.get(batchId) ?? Promise.resolve()
  const run = tail.then(task, task)
  batchQueues.set(
    batchId,
    run.catch((): undefined => undefined),
  )

  return run
}

// ─── Signer ──────────────────────────────────────────────────────────────────
// The batch owner is the Bee node wallet; etherchunk signs stamps with the same
// key Bee itself would use. Read on demand, never cached.

async function readSigner(): Promise<bigint> {
  const v3 = await readFile(getPath(path.join('data-dir', 'keys', 'swarm.key')), 'utf-8')
  const wallet = await Wallet.fromV3(v3, readWalletPasswordOrThrow())

  return BigInt(wallet.getPrivateKeyString())
}

function requireRegisteredBatch(batchId: string): ReclaimableBatch {
  const entry = listReclaimableBatches().find(batch => batch.batchId === batchId.toLowerCase())

  if (!entry) {
    throw new Error(`Batch ${batchId} is not a registered reclaimable drive`)
  }

  return entry
}

// ─── On-chain batch validity (#106) ──────────────────────────────────────────
// The drive list comes from Nook's local registry, so a batch that expired
// on-chain would look alive forever and uploads would die with a raw chunk 400.
// Bee's global batchstore is the authority: GET /batches/:id 404s once the
// batch is gone. A 404 is only trusted while Bee's chain view is near the tip —
// during startup sync the batchstore is incomplete and everything 404s.

export class ExpiredDriveError extends Error {
  constructor() {
    super('This drive has expired on the network — its files are no longer stored and it cannot take new uploads.')
    this.name = 'ExpiredDriveError'
    // ES5 downlevel emit loses the prototype chain on Error subclasses, which
    // silently breaks the `instanceof` check in server.ts.
    Object.setPrototypeOf(this, ExpiredDriveError.prototype)
  }
}

export interface BatchValidity {
  expired: boolean | null
  batchTTL: number | null
}

const validityCache = new Map<string, { value: BatchValidity; checkedAt: number }>()

const VALIDITY_CACHE_MS = 60_000

// Test seam (same pattern as setEtherchunkModuleForTests): jest must not hit a
// real Bee that may or may not be running on this machine.
let validityFetchFn: typeof fetch = async (...args) => fetch(...args)

export function setValidityFetchForTests(fetchFn: typeof fetch | null): void {
  validityFetchFn = fetchFn ?? (async (...args) => fetch(...args))
  validityCache.clear()
}

// Chain lag under which a batchstore 404 is believed. Gnosis blocks are ~5s,
// so 120 blocks ≈ 10 minutes — far behind that means Bee is still syncing.
const TRUSTED_CHAIN_LAG_BLOCKS = 120

async function fetchBatchValidity(batchId: string): Promise<BatchValidity> {
  try {
    const response = await validityFetchFn(`http://127.0.0.1:1633/batches/${batchId}`, {
      signal: AbortSignal.timeout(5000),
    })

    if (response.ok) {
      const body = (await response.json()) as { batchTTL?: number }

      return { expired: false, batchTTL: typeof body.batchTTL === 'number' ? body.batchTTL : null }
    }

    if (response.status === 404) {
      const chain = await validityFetchFn('http://127.0.0.1:1633/chainstate', { signal: AbortSignal.timeout(5000) })

      if (chain.ok) {
        const { chainTip, block } = (await chain.json()) as { chainTip?: number; block?: number }

        if (typeof chainTip === 'number' && typeof block === 'number' && chainTip - block < TRUSTED_CHAIN_LAG_BLOCKS) {
          return { expired: true, batchTTL: null }
        }
      }
    }
  } catch {
    // Bee down or slow — validity unknown
  }

  return { expired: null, batchTTL: null }
}

export async function checkBatchValidity(batchId: string): Promise<BatchValidity> {
  const cached = validityCache.get(batchId)

  if (cached && Date.now() - cached.checkedAt < VALIDITY_CACHE_MS) {
    return cached.value
  }
  const value = await fetchBatchValidity(batchId)

  // Unknowns are not cached so the next listing retries immediately
  if (value.expired !== null) {
    validityCache.set(batchId, { value, checkedAt: Date.now() })
  }

  return value
}

async function requireAliveBatch(batchId: string): Promise<ReclaimableBatch> {
  const entry = requireRegisteredBatch(batchId)

  if ((await checkBatchValidity(entry.batchId)).expired === true) {
    throw new ExpiredDriveError()
  }

  return entry
}

// ─── Expired-drive removal (#106) ────────────────────────────────────────────
// An expired batch is beyond use: Bee refuses its stamps, so the poison guard
// protects nothing and the ledger records chunks the network no longer keeps.
// Removal deletes the whole local record — registry entry, ledger files, and
// folder assignments. Only allowed once expiry is CONFIRMED on-chain, so a
// living drive can never be destroyed through this path.

function removeDriveState(batchId: string): void {
  const { free, db } = ledgerPaths(batchId)
  rmSync(free, { force: true })
  rmSync(db, { force: true })
  const all = readAllFolders()

  if (all[batchId]) {
    delete all[batchId]
    writeAllFolders(all)
  }
  unregisterReclaimableBatch(batchId)
  validityCache.delete(batchId)
}

export async function removeExpiredDrive(batchId: string): Promise<void> {
  const entry = requireRegisteredBatch(batchId)

  if ((await checkBatchValidity(entry.batchId)).expired !== true) {
    throw new Error('Only expired drives can be removed — this drive is still live on the network')
  }
  removeDriveState(entry.batchId)
}

// ─── Upload jobs ─────────────────────────────────────────────────────────────
// POST returns a job id immediately; the UI polls the job for receipt-confirmed
// chunk counts. Finished jobs are kept for pickup and swept after an hour.

export interface UploadJob {
  id: string
  batchId: string
  fileName: string
  chunksUploaded: number
  status: 'uploading' | 'done' | 'error'
  reference?: string
  error?: string
  finishedAt?: number
}

const jobs = new Map<string, UploadJob>()

const JOB_RETENTION_MS = 60 * 60_000

function sweepJobs(): void {
  const now = Date.now()

  jobs.forEach((job, id) => {
    if (job.finishedAt && now - job.finishedAt > JOB_RETENTION_MS) {
      jobs.delete(id)
    }
  })
}

export function getUploadJob(id: string): UploadJob | undefined {
  return jobs.get(id)
}

// Shared job runner: uploadPath is a file OR a directory (etherchunk builds a
// Mantaray manifest for directories, same as classic collection uploads).
function runUploadJob(entry: ReclaimableBatch, displayName: string, uploadPath: string, cleanupDir: string): UploadJob {
  const job: UploadJob = {
    id: randomUUID(),
    batchId: entry.batchId,
    fileName: displayName,
    chunksUploaded: 0,
    status: 'uploading',
  }
  jobs.set(job.id, job)
  sweepJobs()

  enqueue(entry.batchId, async () => {
    try {
      rebuildFreeBitmapIfMissing(entry.batchId, entry.depth)
      const etherchunk = await loadEtherchunk()
      const root = await etherchunk.upload({
        signer: await readSigner(),
        batchId: hexToBytes(entry.batchId),
        batchDepth: entry.depth,
        uploadUrl: 'http://127.0.0.1:1633/chunks',
        stateDir: reclaimableStateDir(),
        path: uploadPath,
        encrypt: entry.encrypted,
        parallelism: 32,
        fetchFn: buildDirectFetch(),
        // Count calls ourselves: etherchunk's per-file counter resets for the
        // manifest phase, so the passed value ends at ~3 instead of the total.
        onProgress: () => {
          job.chunksUploaded += 1
        },
      })
      job.reference = bytesToHex(root)
      job.status = 'done'
    } catch (error) {
      logger.error(`reclaimable upload failed (${displayName} → ${entry.batchId.slice(0, 8)}): ${error}`)
      job.status = 'error'
      job.error = String((error as Error).message ?? error)
    } finally {
      job.finishedAt = Date.now()
      rmSync(cleanupDir, { recursive: true, force: true })
    }
  })

  return job
}

/** An upload body: a buffer, or the request stream itself (piped to disk, never held in memory). */
export type UploadBody = Buffer | NodeJS.ReadableStream

export class EmptyUploadError extends Error {
  constructor() {
    super('request body is required')
  }
}

/** Write the body to `dest`, returning its size. A stream that fails midway leaves no partial file. */
async function writeBody(dest: string, data: UploadBody): Promise<number> {
  if (Buffer.isBuffer(data)) {
    writeFileSync(dest, data)

    return data.length
  }

  try {
    await pipeline(data, createWriteStream(dest))
  } catch (error) {
    rmSync(dest, { force: true })
    throw error
  }

  return statSync(dest).size
}

/**
 * The last part of a name that came from the dashboard, as a plain file or
 * folder name. `path.basename('..')` is `..`, which joined to a temp dir is
 * the system temp folder itself — so `.`, `..` and empty names get the fallback.
 */
export function safeEntryName(raw: string, fallback: string): string {
  const base = path.basename(String(raw ?? '').trim()).trim()

  return !base || base === '.' || base === '..' ? fallback : base
}

export async function startUpload(batchId: string, fileName: string, data: UploadBody): Promise<UploadJob> {
  const entry = await requireAliveBatch(batchId)
  sweepOrphanTempDirs()
  // The temp file carries the real file name (inside a throwaway dir)
  // because etherchunk records the upload path in its registry.
  const dir = await mkdtemp(path.join(tmpdir(), 'nook-reclaimable-'))
  const file = path.join(dir, safeEntryName(fileName, 'file'))

  try {
    if ((await writeBody(file, data)) === 0) throw new EmptyUploadError()
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }

  return runUploadJob(entry, fileName, file, dir)
}

// ─── Folder upload staging ───────────────────────────────────────────────────
// The renderer can't send a directory in one request without multipart, so it
// stages files one raw-body POST at a time, then commits: the staged tree is
// handed to etherchunk as a directory (→ Mantaray manifest, kind 'manifest').

interface UploadStage {
  id: string
  batchId: string
  dir: string
  createdAt: number
  fileCount: number
}

const stages = new Map<string, UploadStage>()

const STAGE_RETENTION_MS = 60 * 60_000

function sweepStages(): void {
  const now = Date.now()

  stages.forEach((stage, id) => {
    if (now - stage.createdAt > STAGE_RETENTION_MS) {
      rmSync(stage.dir, { recursive: true, force: true })
      stages.delete(id)
    }
  })
  sweepOrphanTempDirs(now)
}

/** Older than any upload runs — a live upload's temp dir is never touched. */
const ORPHAN_TEMP_AGE_MS = 24 * 60 * 60_000

/**
 * Temp dirs left by earlier sessions: stages that were never committed
 * (cancelled, failed, or open when Nook quit — `stages` lives in memory, so
 * after a restart nothing else removes them) and upload dirs whose cleanup
 * never ran.
 */
export function sweepOrphanTempDirs(now = Date.now()): void {
  const tmp = tmpdir()
  const live = new Set(Array.from(stages.values(), stage => stage.dir))

  try {
    for (const name of readdirSync(tmp)) {
      if (!name.startsWith('nook-reclaimable-')) continue
      const dir = path.join(tmp, name)

      if (live.has(dir)) continue

      try {
        if (now - statSync(dir).mtimeMs > ORPHAN_TEMP_AGE_MS) rmSync(dir, { recursive: true, force: true })
      } catch {
        // Gone already, or not ours to remove — skip.
      }
    }
  } catch (error) {
    logger.warn(`reclaimable: could not sweep temp dirs: ${error}`)
  }
}

export async function createUploadStage(batchId: string): Promise<{ stageId: string }> {
  const entry = await requireAliveBatch(batchId)
  const dir = await mkdtemp(path.join(tmpdir(), 'nook-reclaimable-stage-'))
  const stage: UploadStage = { id: randomUUID(), batchId: entry.batchId, dir, createdAt: Date.now(), fileCount: 0 }
  stages.set(stage.id, stage)
  sweepStages()

  return { stageId: stage.id }
}

export async function addFileToStage(
  stageId: string,
  relPath: string,
  data: UploadBody,
): Promise<{ fileCount: number }> {
  const stage = stages.get(stageId)

  if (!stage) {
    throw new Error('Unknown upload stage')
  }

  // The relative path comes from the renderer — reject anything that could
  // escape the staging dir.
  const normalized = path.normalize(relPath)

  if (path.isAbsolute(normalized) || normalized.split(path.sep).includes('..')) {
    throw new Error(`Invalid file path: ${relPath}`)
  }
  const dest = path.join(stage.dir, normalized)

  if (!dest.startsWith(stage.dir + path.sep)) {
    throw new Error(`Invalid file path: ${relPath}`)
  }
  mkdirSync(path.dirname(dest), { recursive: true })
  await writeBody(dest, data)
  stage.fileCount += 1

  return { fileCount: stage.fileCount }
}

export function commitUploadStage(stageId: string, folderName: string): UploadJob {
  const stage = stages.get(stageId)

  if (!stage) {
    throw new Error('Unknown upload stage')
  }

  if (stage.fileCount === 0) {
    throw new Error('Upload stage is empty')
  }
  // etherchunk records the directory path in its registry — give the staged
  // tree the real folder name so listings show it. If the renderer staged
  // paths already rooted in that folder, the dir exists; otherwise wrap.
  const dirName = safeEntryName(folderName, 'folder')
  const namedDir = path.join(stage.dir, dirName)

  // The upload must stay inside the stage dir, whatever name was sent.
  if (!namedDir.startsWith(stage.dir + path.sep)) {
    throw new Error(`Invalid folder name: ${folderName}`)
  }
  stages.delete(stageId)
  const entry = requireRegisteredBatch(stage.batchId)
  const staged = readdirSync(stage.dir)
  const sameName = staged.includes(dirName) ? statSync(namedDir) : null

  if (!(staged.length === 1 && sameName?.isDirectory())) {
    if (sameName?.isDirectory()) {
      for (const item of staged) {
        if (item !== dirName) {
          renameSync(path.join(stage.dir, item), path.join(namedDir, item))
        }
      }
    } else {
      // Collect everything in a folder of its own first: a staged FILE with
      // the folder's name would otherwise sit where the folder has to go.
      const wrap = path.join(stage.dir, `.nook-wrap-${randomUUID()}`)

      mkdirSync(wrap)

      for (const item of staged) {
        renameSync(path.join(stage.dir, item), path.join(wrap, item))
      }
      renameSync(wrap, namedDir)
    }
  }

  // etherchunk only writes a website-index-document entry when index.html
  // exists, and Bee 404s a manifest root without one — a plain folder of
  // files would not be browseable at /bzz/<ref>/. Generate a minimal listing
  // so the folder link always opens. (Real websites keep their own index.)
  if (!existsSync(path.join(namedDir, 'index.html'))) {
    writeFileSync(path.join(namedDir, 'index.html'), buildFolderIndexHtml(dirName, listFilesRecursive(namedDir)))
  }

  return runUploadJob(entry, folderName, namedDir, stage.dir)
}

function listFilesRecursive(dir: string, prefix = ''): string[] {
  const results: string[] = []

  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      results.push(...listFilesRecursive(path.join(dir, item.name), `${prefix}${item.name}/`))
    } else {
      results.push(`${prefix}${item.name}`)
    }
  }

  return results.sort()
}

function buildFolderIndexHtml(folderName: string, relPaths: string[]): string {
  const escape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const items = relPaths.map(p => `<li><a href="${escape(encodeURI(p))}">${escape(p)}</a></li>`).join('\n      ')

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(folderName)}</title>
    <style>
      body { font-family: -apple-system, system-ui, sans-serif; max-width: 640px; margin: 3rem auto; padding: 0 1rem; color: #222; }
      h1 { font-size: 1.1rem; }
      ul { list-style: none; padding: 0; }
      li { padding: 0.35rem 0; border-bottom: 1px solid #eee; }
      a { color: #0366d6; text-decoration: none; word-break: break-all; }
      a:hover { text-decoration: underline; }
      p { color: #888; font-size: 0.8rem; }
    </style>
  </head>
  <body>
    <h1>${escape(folderName)}</h1>
    <ul>
      ${items}
    </ul>
    <p>${relPaths.length} file${relPaths.length === 1 ? '' : 's'} · stored on Swarm</p>
  </body>
</html>
`
}

// ─── Organizational folders ──────────────────────────────────────────────────
// Grouping only — no Swarm objects involved. Stored server-side next to the
// ledger (classic drives keep this in localStorage, which fragments across
// origins/reinstalls; reclaimable file lists are server-backed, so their
// folder structure is too).

interface DriveFolders {
  folders: { id: string; name: string }[]
  // file reference (hex) → folder id
  assignments: Record<string, string>
}

function foldersPath(): string {
  return path.join(reclaimableStateDir(), 'folders.json')
}

function readAllFolders(): Record<string, DriveFolders> {
  if (!existsSync(foldersPath())) {
    return {}
  }
  try {
    return JSON.parse(readFileSync(foldersPath(), 'utf-8')) as Record<string, DriveFolders>
  } catch (error) {
    logger.error(`reclaimable folders file unreadable: ${error}`)

    return {}
  }
}

function writeAllFolders(all: Record<string, DriveFolders>): void {
  writeFileSync(foldersPath(), JSON.stringify(all, null, 2))
}

function driveFolders(all: Record<string, DriveFolders>, batchId: string): DriveFolders {
  return all[batchId] ?? { folders: [], assignments: {} }
}

export function createReclaimableFolder(batchId: string, name: string): { id: string; name: string } {
  const entry = requireRegisteredBatch(batchId)
  const all = readAllFolders()
  const drive = driveFolders(all, entry.batchId)
  const folder = { id: randomUUID(), name: name.trim() }

  if (!folder.name) {
    throw new Error('Folder name is required')
  }
  drive.folders.push(folder)
  all[entry.batchId] = drive
  writeAllFolders(all)

  return folder
}

/** Rename a folder — Nook's own label, nothing on Swarm changes. */
export function renameReclaimableFolder(batchId: string, folderId: string, name: string): { id: string; name: string } {
  const entry = requireRegisteredBatch(batchId)
  const all = readAllFolders()
  const drive = driveFolders(all, entry.batchId)
  const folder = drive.folders.find(f => f.id === folderId)
  const trimmed = name.trim()

  if (!folder) {
    throw new Error('Unknown folder')
  }

  if (!trimmed) {
    throw new Error('Folder name is required')
  }
  folder.name = trimmed
  all[entry.batchId] = drive
  writeAllFolders(all)

  return { id: folder.id, name: folder.name }
}

export function deleteReclaimableFolder(batchId: string, folderId: string): void {
  const entry = requireRegisteredBatch(batchId)
  const all = readAllFolders()
  const drive = driveFolders(all, entry.batchId)
  drive.folders = drive.folders.filter(folder => folder.id !== folderId)

  // Files fall back to the drive root
  for (const [reference, assigned] of Object.entries(drive.assignments)) {
    if (assigned === folderId) {
      delete drive.assignments[reference]
    }
  }
  all[entry.batchId] = drive
  writeAllFolders(all)
}

export function assignFileToFolder(batchId: string, reference: string, folderId: string | null): void {
  const entry = requireRegisteredBatch(batchId)
  const all = readAllFolders()
  const drive = driveFolders(all, entry.batchId)

  if (folderId) {
    if (!drive.folders.some(folder => folder.id === folderId)) {
      throw new Error('Unknown folder')
    }
    drive.assignments[reference.toLowerCase()] = folderId
  } else {
    delete drive.assignments[reference.toLowerCase()]
  }
  all[entry.batchId] = drive
  writeAllFolders(all)
}

function removeFolderAssignment(batchId: string, reference: string): void {
  const all = readAllFolders()
  const drive = all[batchId]

  if (drive && drive.assignments[reference.toLowerCase()]) {
    delete drive.assignments[reference.toLowerCase()]
    writeAllFolders(all)
  }
}

// ─── Delete & listing ────────────────────────────────────────────────────────

export async function deleteReclaimableFile(batchId: string, rootHex: string): Promise<EtherchunkStats> {
  const entry = requireRegisteredBatch(batchId)

  return enqueue(entry.batchId, async () => {
    rebuildFreeBitmapIfMissing(entry.batchId, entry.depth)
    const etherchunk = await loadEtherchunk()
    const opts = {
      batchId: hexToBytes(entry.batchId),
      batchDepth: entry.depth,
      stateDir: reclaimableStateDir(),
    }
    await etherchunk.deleteFile({ ...opts, rootHash: hexToBytes(rootHex) })
    removeFolderAssignment(entry.batchId, rootHex)

    return etherchunk.status(opts)
  })
}

export interface ReclaimableDriveView extends ReclaimableBatch {
  folders: { id: string; name: string }[]
  files: {
    name: string
    reference: string
    kind: string
    chunkCount: number
    uploadDate?: number
    folderId?: string
  }[]
  usage: EtherchunkStats | null
  // On-chain validity (#106): null = could not be determined (Bee down/syncing)
  expired: boolean | null
  batchTTL: number | null
}

export async function listReclaimableDrives(): Promise<ReclaimableDriveView[]> {
  const drives: ReclaimableDriveView[] = []

  const allFolders = readAllFolders()

  for (const entry of listReclaimableBatches()) {
    const { folders, assignments } = driveFolders(allFolders, entry.batchId)
    const validity = await checkBatchValidity(entry.batchId)

    try {
      const etherchunk = await loadEtherchunk()
      const opts = {
        batchId: hexToBytes(entry.batchId),
        batchDepth: entry.depth,
        stateDir: reclaimableStateDir(),
      }
      const files = etherchunk.list(opts).map(row => {
        const reference = bytesToHex(row.rootHash)

        return {
          name: path.basename(row.path),
          reference,
          kind: row.kind,
          chunkCount: row.chunkCount,
          uploadDate: row.uploadDate,
          folderId: assignments[reference.toLowerCase()],
        }
      })

      // An expired drive with an empty ledger has nothing to report — no files
      // were lost, so there is no tombstone to show. Clean it up silently.
      // (Only here, where the ledger was actually readable: an unreadable
      // ledger also lists zero files but must never trigger removal.)
      if (validity.expired === true && files.length === 0) {
        logger.info(`removing expired empty reclaimable drive ${entry.batchId.slice(0, 8)}`)
        removeDriveState(entry.batchId)
        continue
      }

      drives.push({
        ...entry,
        ...validity,
        folders,
        files,
        usage: etherchunk.status(opts),
      })
    } catch (error) {
      logger.error(`reclaimable drive listing failed for ${entry.batchId.slice(0, 8)}: ${error}`)
      drives.push({ ...entry, ...validity, folders, files: [], usage: null })
    }
  }

  return drives
}
