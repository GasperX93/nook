import Router from '@koa/router'
import { Bee, PublicKey } from '@ethersphere/bee-js'
import Wallet from 'ethereumjs-wallet'
import { readFile } from 'fs/promises'
import { createServer } from 'http'
import Koa from 'koa'
import koaBodyparser from 'koa-bodyparser'
import mount from 'koa-mount'
import serve from 'koa-static'
import * as path from 'path'
import { Readable } from 'stream'

import PACKAGE_JSON from '../package.json'
import { isApiKey } from './api-key'
import {
  friendlyChainError,
  BATCH_CREATE_GAS_LIMIT,
  CANNOT_RECEIVE_XDAI,
  isNotifyCalldata,
  redeemGiftCode,
  sendBzzTransaction,
  sendNativeMax,
  sendNativeTransaction,
  sendRegistryNotification,
} from './blockchain'
import { clearIdentityCache, isIdentityCacheAvailable, readIdentityCache, writeIdentityCache } from './identity-cache'
import { isBackupAddress, readContactBackup, writeContactBackup } from './contact-backup'
import { readConfigYaml, readWalletPasswordOrThrow, writeConfigYaml } from './config'
import { pauseChequebookRefill } from './chequebook-monitor'
import { getForeignBee } from './foreign-bee'
import { checkFundingNow } from './funding-monitor'
import { runLauncher } from './launcher'
import { BeeManager } from './lifecycle'
import { logger, readNookLogs, readBeeLogs, subscribeLogServerRequests } from './logger'
import { getPath } from './path'
import { port } from './port'
import { isLoopback, nookRpcUrl, rpcRelayMiddleware } from './rpc'
import { beeApiRefusal } from './local-only'
import {
  MIN_RECLAIMABLE_DEPTH,
  RECLAIMABLE_WRITE_BLOCKED_MESSAGE,
  findBlockedBeeWrite,
  isReclaimableBatch,
  registerReclaimableBatch,
} from './reclaimable-registry'
import {
  addFileToStage,
  EmptyUploadError,
  assignFileToFolder,
  commitUploadStage,
  createReclaimableFolder,
  createUploadStage,
  deleteReclaimableFile,
  deleteReclaimableFolder,
  ExpiredDriveError,
  getUploadJob,
  listReclaimableDrives,
  removeExpiredDrive,
  renameReclaimableFolder,
  startUpload,
} from './reclaimable'
import { getAutoExtendSettings, setAutoExtendSetting } from './extend-monitor'
import {
  dismissNotification,
  loadNotifications,
  markNotificationsRead,
  type NotificationType,
  pushNotification,
} from './notifications'
import { getUpdateInfo, installUpdate } from './update-checker'
import { getDriveUsage } from './drive-usage'
import { runSystemStampCheck } from './system-stamp'
import { isReceiptTimeout, listedBatchIds, purchaseOutcome, trackPurchase } from './pending-purchase'
import { purchaseCostPlur, recordPurchase } from './purchases'
import { getWalletActivity } from './wallet-activity'
import { getStatus } from './status'
import { resetCrashLoop } from './supervisor'
import { fetchWithTimeout } from './fetch-timeout'
import { runManualExtend } from './manual-extend'
import { parseChequebookAmount, parseWithdrawRequest } from './withdraw-request'
import { isBatchDepth, isCollectionPath, isPlainObject, isPositiveAmount, isSwarmReference } from './input-checks'
import { writeFeedUpdate } from './feed-update'
import { changeDriveData, importDriveData, loadDriveStore, parseOps, type DriveImport } from './drive-data'
import { changeAccess, driveHead, grantAccess, uploadActMetadata, type ActBee } from './act-head'

const UI_DIST = path.join(__dirname, '..', '..', 'ui')

const AUTO_UPDATE_ENABLED_PLATFORMS = ['darwin', 'win32']

// Server routes that stamp through Bee (uploads, feeds, ACT, grantees) must
// refuse reclaimable-drive batches — see reclaimable-registry.ts for why.
// Returns true when the request was rejected.
function rejectReclaimableStamp(context: { status: number; body: unknown }, stampId: string | undefined): boolean {
  if (stampId && isReclaimableBatch(stampId)) {
    context.status = 403
    context.body = { message: RECLAIMABLE_WRITE_BLOCKED_MESSAGE }

    return true
  }

  return false
}

// Shared by /buy-stamp and /reclaimable — maps batch-creation failures to
// actionable copy instead of a generic error.
function friendlyBatchCreationError(error: unknown): string {
  const beeMessage: string = (error as any)?.responseBody?.message ?? ''
  const errString = String(error)

  if (beeMessage.toLowerCase().includes('syncing')) {
    return 'Your node is still syncing with the network. This can take a few minutes — please try again shortly.'
  }

  if (errString.includes('ECONNREFUSED') || errString.includes('fetch failed')) {
    return 'Your node is still starting up. Please wait a moment and try again.'
  }

  // Bee's generic 500 for a purchase that failed on-chain (R4-6: e.g. out of
  // gas while the network cleaned up expired batches). Bee returns it for
  // several failure points, so don't promise what was or wasn't charged.
  if (beeMessage.toLowerCase().includes('cannot create batch')) {
    return 'The purchase failed on the network — this can happen when the network is busy. Check your balance on the Wallet page, then try again.'
  }

  return 'Failed to create drive. Please try again.'
}

/** Same limits as bee-js's own wait (modules/stamp.js waitForUsable). */
const USABLE_WAIT_MS = 240_000
const USABLE_POLL_MS = 3_000

/**
 * The wait bee-js used to do inside `stamp.create`, now after the purchase is
 * recorded. The drive is bought either way: if it isn't usable in time the
 * route still answers with it, and the dashboard shows it as confirming.
 */
async function waitUntilUsable(batchId: string): Promise<void> {
  const bee = makeBee()

  for (let waited = 0; waited < USABLE_WAIT_MS; waited += USABLE_POLL_MS) {
    try {
      if ((await bee.stamp.get(batchId)).usable) return
    } catch {
      // Not listed yet, or Bee is busy — keep asking.
    }
    await new Promise(resolve => setTimeout(resolve, USABLE_POLL_MS))
  }
  logger.info(`drive ${batchId.slice(0, 8)} is bought but not usable yet`)
}

/** Shown when a purchase was cut off before Bee answered (Bee stopped, connection lost): its fate is open. */
const PURCHASE_INTERRUPTED_MESSAGE =
  'The connection to your node was lost during the purchase. Don’t buy again yet — if the payment went through, the drive appears here by itself within a few minutes. Check your balance on the Wallet page before trying again.'

/**
 * The answer for a purchase that threw. Never "try again" while the payment
 * may still go through — that would pay twice.
 */
function answerFailedPurchase(context: Koa.Context, error: unknown): void {
  if (isReceiptTimeout(error)) {
    context.status = 504
    context.body = { message: PURCHASE_PENDING_MESSAGE, pending: true }

    return
  }

  // The request was cut off with no answer: sent or not, we can't know.
  if (purchaseOutcome(error) === 'unknown' && typeof (error as { status?: number } | null)?.status !== 'number') {
    context.status = 504
    context.body = { message: PURCHASE_INTERRUPTED_MESSAGE, pending: true }

    return
  }
  context.status = 500
  context.body = { message: friendlyBatchCreationError(error) }
}

/** Shown when Bee stopped waiting for a purchase (504): it is still out and usually goes through. */
const PURCHASE_PENDING_MESSAGE =
  'The purchase is taking longer than usual to confirm on the network. Don’t buy again — the drive appears here by itself once it is confirmed, usually within a few minutes.'

export function runServer() {
  const app = new Koa()
  logger.info(`Serving UI from path: ${UI_DIST}`)

  // A 404 on dashboard assets while the server is up means the UI files are
  // unreadable (e.g. poisoned asar reads, see #80) — an error condition, not a
  // routine access. Log it loudly, rate-limited to avoid spam.
  let lastDashboard404 = 0
  let lastRefusalLog = 0
  app.use(async (context, next) => {
    await next()

    if (context.path.startsWith('/dashboard') && context.status === 404 && Date.now() - lastDashboard404 > 60_000) {
      lastDashboard404 = Date.now()
      logger.error(`dashboard asset unreadable (404): ${context.path} — UI serving may be broken, see issue #80`)
    }
  })
  app.use(mount('/dashboard', serve(UI_DIST)))

  // Gnosis RPC relay with automatic fallback (R5-3/R5-14) — Bee's
  // blockchain-rpc-endpoint points here. Before bodyparser: raw body.
  app.use(rpcRelayMiddleware)

  // Pass-through proxy: /bee-api/* → http://127.0.0.1:1633/*
  // Mirrors the Vite dev proxy so renderer code can use `${origin}/bee-api`
  // unchanged in both dev (Vite, port 3002) and prod (Koa, port 3054). Without
  // this, anything using bee-js from the renderer 404s on the prod path.
  // Registered before bodyparser so the request body stream stays intact.
  app.use(async (context, next) => {
    if (!context.path.startsWith('/bee-api')) {
      await next()

      return
    }
    const refusal = isLoopback(context.req.socket?.remoteAddress) ? beeApiRefusal(context.headers) : 'not this computer'

    if (refusal) {
      if (Date.now() - lastRefusalLog > 60_000) {
        lastRefusalLog = Date.now()
        logger.warn(`bee-api: refused ${context.method} ${context.path} (${refusal})`)
      }
      context.status = 403
      context.body = { message: 'Forbidden' }

      return
    }
    const beePath = context.path.replace(/^\/bee-api/, '')

    // Another node holds Nook's ports (R5-11): the dashboard's background work
    // (identity auto-publish, message sends, inbox reads) must not run against
    // it — a republish would pin the user's identity to that node's key.
    if (getForeignBee()) {
      context.status = 503
      context.body = { message: 'Another Bee node is using Nook’s ports — Nook is not talking to it' }

      return
    }

    // Reclaimable-drive batches are stamped client-side against a local slot
    // ledger; a Bee-stamped write to one allocates slots the ledger can't see
    // and eventually loses data (#99). Refuse loudly instead.
    const blockedReason = findBlockedBeeWrite(context.method, beePath, context.headers)

    if (blockedReason) {
      context.status = 403
      context.body = { message: blockedReason }

      return
    }
    const url = `http://127.0.0.1:1633${beePath}${context.search || ''}`
    const headers: Record<string, string> = {}

    for (const [k, v] of Object.entries(context.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v
    }
    // Strip headers Koa / fetch will recompute or that confuse Bee.
    delete headers.host
    delete headers['content-length']
    delete headers.connection
    delete headers['accept-encoding']
    // undici refuses requests carrying Expect (curl adds '100-continue' on
    // large bodies) — browsers never send it, CLI clients always do.
    delete headers.expect
    const hasBody = ['POST', 'PUT', 'PATCH'].includes(context.method)

    // STREAM both directions (big-file findings, 2026-09-21): buffering the
    // whole body peaked at ~3.5× the file size in RSS and hit a hard
    // RangeError wall at 2GB (`new Uint8Array` allocation), while Bee itself
    // ingests 2GB happily. Streaming keeps memory flat regardless of size.
    const body = hasBody ? (Readable.toWeb(context.req) as unknown as BodyInit) : undefined

    // Long deadline for content transfers (a 5-minute cap killed a stalled
    // 100MB download and would kill any big upload on a home uplink); short
    // for control-plane calls, so nothing hangs forever (#94).
    const isTransfer = /^\/(bzz|bytes|chunks|soc)\b/.test(beePath)
    const timeoutMs = isTransfer ? 60 * 60_000 : 5 * 60_000

    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: context.method,
          headers,
          body,
          ...(hasBody ? { duplex: 'half' } : {}),
        } as RequestInit,
        timeoutMs,
      )

      context.status = res.status
      // Forward response headers EXCEPT CORS (the dashboard calls this
      // same-origin; Bee's would also let other sites read the answer)
      // and EXCEPT transfer encodings Koa will recompute.
      res.headers.forEach((value, key) => {
        if (key === 'content-length' || key === 'transfer-encoding' || key === 'connection') return

        // fetch() auto-decompresses; forwarding content-encoding makes the browser
        // try to decode plain bytes → ERR_CONTENT_DECODING_FAILED
        if (key === 'content-encoding') return

        if (key.startsWith('access-control-')) return
        context.set(key, value)
      })
      // Stream the response back — Koa serves Node Readables natively.
      context.body = res.body ? Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]) : null

      // #139: a successful topup through the proxy moved BZZ on-chain —
      // record it (fire-and-forget) so the Activity list can name the drive.
      if (res.status < 300) void observeProxiedTopup(context.method, beePath)
    } catch (e) {
      logger.error(`bee-api proxy failed for ${url}: ${(e as Error).message}`)
      context.status = 502
      context.body = { error: 'Bee node unreachable' }
    }
  })

  app.use(async (context, next) => {
    const corsOrigin = process.env.NODE_ENV === 'development' ? '*' : `http://localhost:${port.value}`
    context.set('Access-Control-Allow-Origin', corsOrigin)
    context.set('Access-Control-Allow-Credentials', 'true')
    context.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Content-Length, Authorization, Accept, X-Requested-With, Referer, Baggage',
    )
    context.set('Access-Control-Allow-Methods', 'POST, GET, PUT, DELETE, OPTIONS')
    await next()
  })

  // Only the error goes to the logger — bodyparser's onerror also passes the
  // Koa ctx, and winston JSON-stringifies extra args: ctx holds a Socket
  // (circular) and the logger itself throws, turning any malformed body into
  // an opaque 500.
  // 10 MB: a browser's first drive-data import carries its whole file list
  // (the 1 MB default fits a few thousand files; shared drives carry theirs too).
  app.use(koaBodyparser({ jsonLimit: '10mb', onerror: error => logger.error(error) }))
  const router = new Router()

  // Open endpoints without any authentication
  router.get('/info', context => {
    context.body = {
      name: 'nook',
      version: PACKAGE_JSON.version,
      autoUpdateEnabled: AUTO_UPDATE_ENABLED_PLATFORMS.includes(process.platform),
    }
  })
  router.use(async (context, next) => {
    const { authorization } = context.headers

    if (!isApiKey(authorization)) {
      context.status = 401
      context.body = 'Unauthorized'

      return
    }
    await next()
  })

  // Authenticated endpoints
  router.get('/status', context => {
    context.body = getStatus()
  })

  // Onboarding's "I've sent funds — check now" (R5-15): run the funding
  // monitor's balance check immediately — the check that actually decides
  // the step — instead of waiting for its next 15 s poll.
  router.post('/funding/check', async context => {
    context.body = await checkFundingNow()
  })

  // Bee readiness, always answered 200 (R5-15): Bee itself answers 400 while
  // it warms up / re-syncs, and the browser prints every one of those as a
  // red console error when the dashboard polls it directly for minutes.
  router.get('/bee-readiness', async context => {
    try {
      const res = await fetchWithTimeout('http://127.0.0.1:1633/readiness', {}, 5_000)
      const json = (await res.json().catch(() => ({}))) as { status?: string }

      context.body = { ready: res.ok && json.status === 'ready' }
    } catch {
      context.body = { ready: false }
    }
  })
  router.get('/identity-cache', context => {
    context.body = {
      available: isIdentityCacheAvailable(),
      value: readIdentityCache(),
    }
  })
  router.post('/identity-cache', context => {
    const body = context.request.body as { value?: string }

    if (typeof body?.value !== 'string') {
      context.status = 400
      context.body = { error: 'Missing or invalid "value"' }

      return
    }
    const ok = writeIdentityCache(body.value)
    context.body = { stored: ok, available: isIdentityCacheAvailable() }
  })
  router.delete('/identity-cache', context => {
    clearIdentityCache()
    context.body = { cleared: true }
  })
  // Contacts in the app folder (#192) — one file per identity.
  router.get('/contact-backup/:address', context => {
    const address = context.params.address.toLowerCase()

    if (!isBackupAddress(address)) {
      context.status = 400
      context.body = { error: 'Invalid address' }

      return
    }
    context.body = { backup: readContactBackup(address) }
  })
  router.post('/contact-backup/:address', context => {
    const address = context.params.address.toLowerCase()

    if (!isBackupAddress(address) || !writeContactBackup(address, context.request.body)) {
      context.status = 400
      context.body = { error: 'Invalid address or backup' }

      return
    }
    context.body = { stored: true }
  })
  // Classic drive data in the app — the same in every browser on this computer.
  router.get('/drive-data', context => {
    context.body = loadDriveStore()
  })
  router.post('/drive-data/ops', context => {
    const ops = parseOps((context.request.body as { ops?: unknown })?.ops)

    if (!ops) {
      context.status = 400
      context.body = { message: 'Invalid ops' }

      return
    }
    context.body = changeDriveData(ops)
  })
  router.post('/drive-data/import', context => {
    const body = context.request.body as DriveImport | undefined

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      context.status = 400
      context.body = { message: 'Invalid import' }

      return
    }
    context.body = importDriveData(body)
  })
  router.get('/peers', async context => {
    try {
      const peers = await makeBee().connectivity.getPeers()

      context.body = { connections: peers.length }
    } catch (error) {
      logger.error(error)
      context.body = { connections: 0 }
    }
  })
  router.post('/config', context => {
    // A string or an array would be written into config.yaml key by key.
    if (!isPlainObject(context.request.body)) {
      context.status = 400
      context.body = { message: 'The config change must be an object of settings' }

      return
    }

    writeConfigYaml(context.request.body)
    context.body = readConfigYaml()
  })
  router.get('/config', context => {
    context.body = readConfigYaml()
  })
  router.get('/logs/nook', async context => {
    context.body = await readNookLogs()
  })
  router.get('/logs/bee', async context => {
    try {
      context.body = await readBeeLogs()
    } catch (e) {
      // Bee might not be started and hence the logs might not be available
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        context.status = 400

        return
      }

      throw e
    }
  })
  router.post('/restart', async context => {
    resetCrashLoop()
    BeeManager.stop()
    await BeeManager.waitForSigtermToFinish()
    runLauncher()
    context.body = { success: true }
  })
  router.post('/redeem', async context => {
    const { giftCode } = context.request.body as { giftCode: string }

    if (!giftCode) {
      context.status = 400
      context.body = { message: 'giftCode is required' }

      return
    }
    const blockchainRpcEndpoint = nookRpcUrl()
    try {
      const { ethereum: nodeAddress } = await makeBee().connectivity.getNodeAddresses()
      await redeemGiftCode(giftCode, nodeAddress.toString(), blockchainRpcEndpoint)
      context.body = { success: true }
    } catch (error) {
      logger.error(error)
      const msg = (error as Error).message ?? ''
      let friendly = friendlyChainError(msg) ?? 'Failed to redeem gift code'

      if (msg.includes('REPLACEMENT_UNDERPRICED') || msg.includes('replacement transaction underpriced')) {
        friendly = 'A previous transaction is still pending. Please wait a moment and try again.'
      } else if (msg.includes('NONCE_EXPIRED') || msg.includes('nonce too low')) {
        friendly = 'A previous transaction just completed. Please try again.'
      } else if (msg.includes('INSUFFICIENT_FUNDS') || msg.includes('insufficient funds')) {
        friendly = 'Gift wallet has insufficient funds to cover gas fees.'
      } else if (msg && !friendlyChainError(msg)) {
        friendly = msg
      }
      context.status = 500
      context.body = { message: friendly }
    }
  })
  router.post('/feed-update', async context => {
    const { topicHex, reference, stampId } = context.request.body as {
      topicHex: string
      reference: string
      stampId: string
    }

    if (!topicHex || !reference || !stampId) {
      context.status = 400
      context.body = { message: 'topicHex, reference, and stampId are required' }

      return
    }

    if (rejectReclaimableStamp(context, stampId)) {
      return
    }
    try {
      const feedManifestAddress = await createFeedUpdate(topicHex, reference, stampId)
      context.body = { feedManifestAddress }
    } catch (error) {
      logger.error(error)
      context.status = 500
      context.body = {
        message: 'Could not update the permanent address. Check that the drive has space left and try again.',
      }
    }
  })
  router.get('/feed-read', async context => {
    const topicHex = context.query.topic as string
    const owner = context.query.owner as string

    if (!topicHex || !owner) {
      context.status = 400
      context.body = { message: 'topic and owner query params are required' }

      return
    }

    try {
      const bee = makeBee()
      const reader = bee.feed.makeReader(topicHex, owner)
      const result = await reader.downloadReference()
      const data = await bee.data.download(result.reference.toHex())
      context.type = 'application/octet-stream'
      context.body = Buffer.from(data.toUint8Array())
    } catch (error) {
      logger.error(error)
      context.status = 404
      context.body = { message: 'Feed not found' }
    }
  })

  router.post('/upload-bytes', async context => {
    const { stampId, data } = context.request.body as { stampId: string; data: string }

    if (!stampId || !data) {
      context.status = 400
      context.body = { message: 'stampId and data are required' }

      return
    }

    if (rejectReclaimableStamp(context, stampId)) {
      return
    }

    try {
      const bee = makeBee()
      // deferred: false — this uploads the public wrapper that a drive's
      // metadata feed points at. The feed slot itself (SOC) is always pushed
      // directly by Bee; without this the wrapper could sit in the local
      // store awaiting the background pusher, and quitting the app right
      // after sharing strands it — recipients then get "could not access
      // this drive" even though the feed resolves. See #86.
      const result = await bee.data.upload(stampId, data, { deferred: false })
      context.body = { reference: result.reference.toHex() }
    } catch (error) {
      logger.error(error)
      context.status = 500
      context.body = { message: 'Upload failed' }
    }
  })

  router.post('/buy-stamp', async context => {
    // encrypted / autoExtendMonths: what the dashboard would set once the
    // purchase answers — used only when Bee stops waiting (pending-purchase.ts).
    const { amount, depth, immutable, label, encrypted, autoExtendMonths } = context.request.body as {
      amount: string
      depth: number
      immutable: boolean
      label?: string
      encrypted?: boolean
      autoExtendMonths?: number
    }

    // Checked before anything is sent or noted: a malformed amount used to fail
    // inside the purchase and was answered like a payment of unknown fate.
    if (!isPositiveAmount(amount) || !isBatchDepth(depth)) {
      context.status = 400
      context.body = { message: 'amount (a whole number above zero) and depth (17 or more) are required' }

      return
    }

    // Taken before the purchase: tells a late-mined batch apart (pending-purchase.ts).
    const knownIds = await listedBatchIds()

    try {
      // Noted before it is sent: a purchase cut off mid-way still gets its name.
      const batchID = await trackPurchase(
        {
          knownIds,
          depth,
          label,
          amountPlur: purchaseCostPlur(amount, depth),
          encrypted: Boolean(encrypted),
          ...(Number(autoExtendMonths) > 0 ? { autoExtendMonths: Number(autoExtendMonths) } : {}),
        },
        // Not waiting for "usable" inside the purchase: Bee's answer is recorded
        // the moment it comes, and the wait follows.
        async () =>
          makeBee().stamp.create(
            amount,
            depth,
            { immutableFlag: Boolean(immutable), label, waitForUsable: false },
            { headers: { 'Gas-Limit': BATCH_CREATE_GAS_LIMIT } },
          ),
      )

      recordPurchase({
        kind: 'create',
        batchId: batchID.toString(),
        label,
        amountPlur: purchaseCostPlur(amount, depth),
      })
      await waitUntilUsable(batchID.toString())
      context.body = { batchID: batchID.toString() }
    } catch (error) {
      logger.error(error)
      answerFailedPurchase(context, error)
    }
  })

  // "Extend drive" by hand: more time, and for a normal drive more space
  // (manual-extend.ts). Body: { batchId, amount (per chunk), depth? }.
  router.post('/extend-drive', async context => {
    const answer = await runManualExtend(context.request.body, {
      beeFetch: async (beePath, init, timeoutMs = 15_000) => {
        const beePassword = readConfigYaml().password as string | undefined

        return fetchWithTimeout(
          `http://127.0.0.1:1633${beePath}`,
          { ...init, headers: beePassword ? { Authorization: `Bearer ${beePassword}` } : {} },
          timeoutMs,
        )
      },
      isReclaimable: isReclaimableBatch,
      isForeignBee: () => Boolean(getForeignBee()),
      recordTopup: record => recordPurchase({ kind: 'topup', ...record }),
      log: message => logger.info(message),
    })

    context.status = answer.status
    context.body = answer.body
  })

  // ─── Reclaimable drives (#99) ─────────────────────────────────────────────
  // Drives whose batches are stamped client-side by the reclaimable engine, so
  // deleting a file frees its slots and capacity comes back. Batches created
  // here are registered as reclaimable and refused by every Bee-stamping path
  // above (ledger poisoning guard). Upload/delete/ledger endpoints follow with
  // the etherchunk integration (design doc M1).

  router.post('/reclaimable', async context => {
    const { amount, depth, encrypted, label, autoExtendMonths } = context.request.body as {
      amount: string
      depth: number
      encrypted?: boolean
      label?: string
      autoExtendMonths?: number
    }

    if (!isPositiveAmount(amount) || !isBatchDepth(depth)) {
      context.status = 400
      context.body = { message: 'amount (a whole number above zero) and depth are required' }

      return
    }

    if (depth < MIN_RECLAIMABLE_DEPTH) {
      context.status = 400
      context.body = { message: `Reclaimable drives require depth ${MIN_RECLAIMABLE_DEPTH} or higher` }

      return
    }

    const knownIds = await listedBatchIds()

    try {
      // Always immutable: slot reuse works there (spike-verified) and it
      // matches the default drive type everywhere else in Nook.
      const batchID = (
        await trackPurchase(
          {
            knownIds,
            depth,
            label,
            amountPlur: purchaseCostPlur(amount, depth),
            reclaimable: { encrypted: Boolean(encrypted) },
            ...(Number(autoExtendMonths) > 0 ? { autoExtendMonths: Number(autoExtendMonths) } : {}),
          },
          async () =>
            makeBee().stamp.create(
              amount,
              depth,
              { immutableFlag: true, label, waitForUsable: false },
              { headers: { 'Gas-Limit': BATCH_CREATE_GAS_LIMIT } },
            ),
        )
      ).toString()

      recordPurchase({ kind: 'create', batchId: batchID, label, amountPlur: purchaseCostPlur(amount, depth) })
      registerReclaimableBatch({
        batchId: batchID,
        depth,
        encrypted: Boolean(encrypted),
        label,
        createdAt: new Date().toISOString(),
      })
      await waitUntilUsable(batchID)
      context.body = { batchID }
    } catch (error) {
      logger.error(error)
      answerFailedPurchase(context, error)
    }
  })

  router.get('/reclaimable', async context => {
    context.body = { drives: await listReclaimableDrives() }
  })

  // ─── Wallet activity (#139) — audit surface for automatic spending ────────
  router.get('/wallet-activity', async context => {
    context.body = await getWalletActivity(undefined, undefined, { fresh: context.query.fresh === '1' })
  })

  // ─── Notifications (#138) — the bell's event feed ─────────────────────────
  // Update availability (phase 1): the Settings row renders from this.
  router.get('/update', context => {
    context.body = getUpdateInfo()
  })

  // The Update button: restart into the downloaded version, or as soon as it's downloaded.
  router.post('/update/install', async context => {
    context.body = { status: await installUpdate() }
  })

  // Manual reserve creation (#13): the banner's "Create it now" — runs the
  // same guarded purchase pass the monitor uses (light mode, chain synced,
  // no existing batch, funds cover cost), immediately instead of on the next
  // 60s tick. Safe to spam: every guard re-checks server-side.
  router.post('/system-stamp/create', async context => {
    const result = await runSystemStampCheck()

    context.body = { result, created: result === 'bought' }
  })

  router.get('/notifications', context => {
    // Dismissed events stay in the store (the Activity list labels from
    // them) but are the user's "done with this" — the panel never re-shows.
    context.body = { notifications: loadNotifications().filter(n => n.dismissedAt === undefined) }
  })

  router.post('/notifications/read', context => {
    const { ids } = (context.request.body ?? {}) as { ids?: string[] }

    context.body = { marked: markNotificationsRead(Array.isArray(ids) ? ids : undefined) }
  })

  router.post('/notifications/dismiss', context => {
    const { id } = (context.request.body ?? {}) as { id?: string }

    if (typeof id !== 'string' || !id) {
      context.status = 400
      context.body = { message: 'id is required' }

      return
    }
    context.body = { dismissed: dismissNotification(id) }
  })

  // Client-created events (future types like connection requests) join the
  // same permanent feed. Desktop firing stays a server-side decision.
  router.post('/notifications', context => {
    const { type, title, body, link, data } = (context.request.body ?? {}) as Record<string, unknown>

    if (typeof type !== 'string' || typeof title !== 'string' || typeof body !== 'string') {
      context.status = 400
      context.body = { message: 'type, title and body are required' }

      return
    }
    try {
      context.body = {
        notification: pushNotification({
          type: type as NotificationType,
          title,
          body,
          link: typeof link === 'string' ? link : undefined,
          data: typeof data === 'object' && data !== null ? (data as Record<string, string | number>) : undefined,
        }),
      }
    } catch (error) {
      context.status = 400
      context.body = { message: String((error as Error).message ?? error) }
    }
  })

  // Stored bytes per drive, from Bee's bucket counts (see drive-usage.ts).
  router.get('/drive-usage', async context => {
    context.body = { usage: await getDriveUsage() }
  })

  // ─── Auto-extend (#129) — per-drive settings for the extend monitor ───────
  router.get('/auto-extend', context => {
    context.body = { settings: getAutoExtendSettings() }
  })

  router.put('/auto-extend/:batch', context => {
    const { enabled, months } = (context.request.body ?? {}) as { enabled?: boolean; months?: number }

    if (typeof enabled !== 'boolean' || typeof months !== 'number') {
      context.status = 400
      context.body = { message: 'enabled (boolean) and months (number) are required' }

      return
    }
    try {
      context.body = { entry: setAutoExtendSetting(context.params.batch, enabled, months) }
    } catch (error) {
      context.status = 400
      context.body = { message: String((error as Error).message ?? error) }
    }
  })

  // Raw octet-stream body (bodyparser ignores it, so the stream is intact);
  // file name travels in the query. Returns a job id immediately — the upload
  // pushes every chunk directly (receipt-backed), and the UI polls the job for
  // network-confirmed progress.
  router.post('/reclaimable/:batch/upload', async context => {
    const fileName = context.query.name as string

    if (!fileName) {
      context.status = 400
      context.body = { message: 'name query param is required' }

      return
    }

    try {
      // Streamed straight to disk — a multi-GB file must not sit in memory.
      const job = await startUpload(context.params.batch, fileName, context.req)
      context.body = { uploadId: job.id }
    } catch (error) {
      logger.error(error)

      if (error instanceof EmptyUploadError) {
        context.status = 400
        context.body = { message: error.message }

        return
      }

      if (error instanceof ExpiredDriveError) {
        context.status = 410
        context.body = { message: error.message }

        return
      }
      context.status = 404
      context.body = { message: 'Not a reclaimable drive' }
    }
  })

  // Folder upload: stage files one raw-body POST at a time, then commit —
  // the staged tree uploads as a directory (Mantaray manifest).
  router.post('/reclaimable/:batch/stage', async context => {
    try {
      context.body = await createUploadStage(context.params.batch)
    } catch (error) {
      logger.error(error)

      if (error instanceof ExpiredDriveError) {
        context.status = 410
        context.body = { message: error.message }

        return
      }
      context.status = 404
      context.body = { message: 'Not a reclaimable drive' }
    }
  })

  router.post('/reclaimable/stage/:id/file', async context => {
    const relPath = context.query.path as string

    if (!relPath) {
      context.status = 400
      context.body = { message: 'path query param is required' }

      return
    }

    try {
      context.body = await addFileToStage(context.params.id, relPath, context.req)
    } catch (error) {
      logger.error(error)
      context.status = 400
      context.body = { message: String((error as Error).message ?? error) }
    }
  })

  router.post('/reclaimable/stage/:id/commit', context => {
    const name = context.query.name as string

    if (!name) {
      context.status = 400
      context.body = { message: 'name query param is required' }

      return
    }
    try {
      const job = commitUploadStage(context.params.id, name)
      context.body = { uploadId: job.id }
    } catch (error) {
      logger.error(error)
      context.status = 400
      context.body = { message: String((error as Error).message ?? error) }
    }
  })

  router.get('/reclaimable/upload/:id', context => {
    const job = getUploadJob(context.params.id)

    if (!job) {
      context.status = 404
      context.body = { message: 'Unknown upload' }

      return
    }
    context.body = job
  })

  // Organizational folders — grouping only, no Swarm objects. Server-side so
  // the structure survives origins and reinstalls (unlike classic localStorage).
  router.post('/reclaimable/:batch/folders', context => {
    const { name } = context.request.body as { name?: string }

    if (!name?.trim()) {
      context.status = 400
      context.body = { message: 'name is required' }

      return
    }
    try {
      context.body = createReclaimableFolder(context.params.batch, name)
    } catch (error) {
      logger.error(error)
      context.status = 404
      context.body = { message: 'Not a reclaimable drive' }
    }
  })

  router.patch('/reclaimable/:batch/folders/:id', context => {
    const { name } = context.request.body as { name?: string }

    if (!name?.trim()) {
      context.status = 400
      context.body = { message: 'name is required' }

      return
    }
    try {
      context.body = renameReclaimableFolder(context.params.batch, context.params.id, name)
    } catch (error) {
      logger.error(error)
      const message = String((error as Error).message ?? error)
      context.status = message === 'Unknown folder' ? 404 : 400
      context.body = { message }
    }
  })

  router.delete('/reclaimable/:batch/folders/:id', context => {
    try {
      deleteReclaimableFolder(context.params.batch, context.params.id)
      context.body = { deleted: true }
    } catch (error) {
      logger.error(error)
      context.status = 404
      context.body = { message: 'Not a reclaimable drive' }
    }
  })

  router.patch('/reclaimable/:batch/files/:root/folder', context => {
    const { folderId } = context.request.body as { folderId?: string | null }

    try {
      assignFileToFolder(context.params.batch, context.params.root, folderId ?? null)
      context.body = { moved: true }
    } catch (error) {
      logger.error(error)
      context.status = 400
      context.body = { message: String((error as Error).message ?? error) }
    }
  })

  router.delete('/reclaimable/:batch/files/:root', async context => {
    try {
      const usage = await deleteReclaimableFile(context.params.batch, context.params.root)
      context.body = { deleted: true, usage }
    } catch (error) {
      logger.error(error)
      const message = String((error as Error).message ?? error)
      context.status = message.includes('not a registered') || message.includes('File not found') ? 404 : 500
      context.body = { message: 'Could not delete the file' }
    }
  })

  // Remove an EXPIRED drive's local record — registry entry, ledger, folders
  // (#106). Refused while the batch is still live on-chain, so this can never
  // destroy a working drive.
  router.delete('/reclaimable/:batch', async context => {
    try {
      await removeExpiredDrive(context.params.batch)
      context.body = { removed: true }
    } catch (error) {
      logger.error(error)
      const message = String((error as Error).message ?? error)

      if (message.includes('not a registered')) {
        context.status = 404
        context.body = { message: 'Not a reclaimable drive' }
      } else if (message.includes('still live')) {
        context.status = 409
        context.body = { message: 'This drive is still live on the network — only expired drives can be removed' }
      } else {
        context.status = 500
        context.body = { message: 'Could not remove the drive' }
      }
    }
  })

  // ─── ACT proxy endpoints ──────────────────────────────────────────────────
  // Bee ACT endpoints require Bearer auth. We proxy them so the browser UI
  // doesn't need the Bee password. Downloads are also proxied because the
  // browser strips custom headers (swarm-act-*) on cross-origin requests.

  router.post('/act/upload-metadata', async context => {
    const { stampId, data, historyRef } = context.request.body as {
      stampId: string
      data: string // JSON string
      historyRef?: string
    }

    if (!stampId || !data) {
      context.status = 400
      context.body = { message: 'stampId and data are required' }

      return
    }

    if (rejectReclaimableStamp(context, stampId)) {
      return
    }

    try {
      // Encrypted under the drive's head as the app keeps it, not the browser's copy.
      context.body = await uploadActMetadata(makeActBee(), stampId, Buffer.from(data, 'utf-8'), historyRef)
    } catch (error) {
      logger.error(error)
      context.status = beeStatus(error) ?? 500
      context.body = { message: 'ACT metadata upload failed' }
    }
  })

  // The drive's ACT head for an encrypted upload — created once, here, when the drive has none.
  router.post('/act/head/:batch', async context => {
    const { batch } = context.params
    const { historyRef } = (context.request.body ?? {}) as { historyRef?: string }

    if (rejectReclaimableStamp(context, batch)) {
      return
    }

    try {
      context.body = { historyRef: await driveHead(makeActBee(), batch, historyRef) }
    } catch (error) {
      logger.error(error)
      context.status = beeStatus(error) ?? 500
      context.body = { message: 'Could not prepare the encrypted drive' }
    }
  })

  router.get('/act/download/:hash', async context => {
    const { hash } = context.params
    const actPublisher = context.query.publisher as string
    const actHistoryRef = context.query.history as string

    if (!actPublisher || !actHistoryRef) {
      context.status = 400
      context.body = { message: 'publisher and history query params are required' }

      return
    }

    // Both end up in a URL to Bee, sent with Bee's password. A route parameter
    // arrives decoded, so without this `..%2F..%2Fwallet` would leave /bzz/.
    const queryPath = context.query.path

    if (!isSwarmReference(hash) || (typeof queryPath === 'string' && !isCollectionPath(queryPath))) {
      context.status = 400
      context.body = { message: 'Not a valid address or file path' }

      return
    }

    try {
      const beePassword = readConfigYaml().password as string | undefined
      const headers: Record<string, string> = {
        'swarm-act': 'true',
        'swarm-act-publisher': actPublisher,
        'swarm-act-history-address': actHistoryRef,
      }

      if (beePassword) headers.Authorization = `Bearer ${beePassword}`

      // One file inside an encrypted folder (re-publish reads a folder this way).
      const filePath = typeof context.query.path === 'string' ? context.query.path : ''
      let response: Response

      if (filePath) {
        const encoded = filePath.split('/').map(encodeURIComponent).join('/')

        response = await actTransferFetch(`http://127.0.0.1:1633/bzz/${hash}/${encoded}`, headers)
      } else {
        // Try /bzz first (files/collections), then /bytes (raw data like metadata)
        response = await actTransferFetch(`http://127.0.0.1:1633/bzz/${hash}/`, headers)

        if (!response.ok) {
          // The first answer is not read: let go of it, or its connection stays open.
          await response.body?.cancel().catch((): void => undefined)
          response = await actTransferFetch(`http://127.0.0.1:1633/bytes/${hash}`, headers)
        }
      }

      if (!response.ok) {
        await response.body?.cancel().catch((): void => undefined)
        context.status = response.status
        context.body = { message: `ACT download failed: ${response.statusText}` }

        return
      }

      // STREAM (#18): buffering the whole file here meant a silent multi-GB
      // wait (and matching RSS) before the browser saw byte one. Forward
      // content-length so the client can render real progress.
      const contentType = response.headers.get('content-type')
      const contentLength = response.headers.get('content-length')
      const disposition = response.headers.get('content-disposition')

      if (contentType) context.type = contentType

      if (contentLength) context.set('Content-Length', contentLength)

      if (disposition) context.set('Content-Disposition', disposition)
      context.status = 200
      context.body = response.body ? Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]) : null
    } catch (error) {
      logger.error(error)
      context.status = 500
      context.body = { message: 'ACT download failed' }
    }
  })

  router.post('/grantee', async context => {
    const { stampId, grantees, historyRef, granteeRef } = context.request.body as {
      stampId: string
      grantees: string[]
      historyRef?: string
      granteeRef?: string
    }

    if (!stampId || !grantees?.length) {
      context.status = 400
      context.body = { message: 'stampId and grantees are required' }

      return
    }

    if (rejectReclaimableStamp(context, stampId)) {
      return
    }

    try {
      // Adds to the drive's existing list when there is one (act-head.ts).
      context.body = await grantAccess(makeActBee(), stampId, grantees, { historyRef, granteeRef })
    } catch (error) {
      logger.error(error)
      context.status = beeStatus(error) ?? 500
      context.body = { message: 'Failed to create grantee list' }
    }
  })

  router.get('/grantee/:ref', async context => {
    const { ref } = context.params

    try {
      context.body = { grantees: await makeActBee().listGrantees(ref) }
    } catch (error) {
      logger.error(error)
      context.status = 500
      context.body = { message: 'Failed to get grantees' }
    }
  })

  router.patch('/grantee/:ref', async context => {
    const { ref } = context.params
    const { stampId, historyRef, add, revoke } = context.request.body as {
      stampId: string
      historyRef: string
      add?: string[]
      revoke?: string[]
    }

    if (!stampId || !historyRef) {
      context.status = 400
      context.body = { message: 'stampId and historyRef are required' }

      return
    }

    if (rejectReclaimableStamp(context, stampId)) {
      return
    }

    try {
      context.body = await changeAccess(makeActBee(), stampId, { add, revoke }, { historyRef, granteeRef: ref })
    } catch (error) {
      logger.error(error)
      context.status = beeStatus(error) ?? 500
      context.body = { message: 'Failed to update grantees' }
    }
  })

  // First-contact ping (swarm-notify registry) paid by the node wallet, so
  // messaging needs no external wallet. Destination is fixed server-side and
  // only notify(bytes32,bytes) calldata is accepted — this route can never
  // make the node key sign anything else.
  router.post('/notify-ping', async context => {
    const { data } = context.request.body as { data?: unknown }

    if (!isNotifyCalldata(data)) {
      context.status = 400
      context.body = { message: 'Not a registry notify call' }

      return
    }
    const blockchainRpcEndpoint = nookRpcUrl()
    const privateKeyString = await getPrivateKey()

    try {
      const { transaction } = await sendRegistryNotification(privateKeyString, data, blockchainRpcEndpoint)

      context.body = { success: true, txHash: transaction.hash }
    } catch (error) {
      logger.error(error)
      const code = (error as { code?: string })?.code
      const message = String((error as { message?: string })?.message ?? error)

      if (code === 'INSUFFICIENT_FUNDS' || /insufficient funds/i.test(message)) {
        context.status = 402
        context.body = {
          message: 'Your node wallet needs a little xDAI to notify new contacts — add some on the Wallet page.',
        }

        return
      }
      context.status = 500
      context.body = { message: 'Could not send the notification on Gnosis Chain — try again in a moment.' }
    }
  })

  router.post('/withdraw', async context => {
    const request = parseWithdrawRequest(context.request.body)

    if ('error' in request) {
      context.status = 400
      context.body = { message: request.error }

      return
    }
    const { to } = request
    const blockchainRpcEndpoint = nookRpcUrl()
    const privateKeyString = await getPrivateKey()

    // Bee's refill and this withdraw sign from the same wallet: no refill
    // while one is going out (chequebook-monitor.ts).
    pauseChequebookRefill()

    try {
      const result =
        request.token === 'bzz'
          ? await sendBzzTransaction(privateKeyString, to, request.amount, blockchainRpcEndpoint)
          : request.max
            ? await sendNativeMax(privateKeyString, to, blockchainRpcEndpoint)
            : await sendNativeTransaction(privateKeyString, to, request.amount, blockchainRpcEndpoint)

      context.body = { success: true, txHash: result.transaction.hash }
    } catch (error) {
      logger.error(error)
      const msg = (error as Error).message ?? ''
      let friendly = friendlyChainError(msg) ?? 'Withdraw failed'

      if (msg.includes('REPLACEMENT_UNDERPRICED') || msg.includes('replacement transaction underpriced')) {
        friendly = 'A previous transaction is still pending. Please wait a moment and try again.'
      } else if (msg.includes('INSUFFICIENT_FUNDS') || msg.includes('insufficient funds')) {
        friendly = 'Insufficient funds to cover gas fees.'
      } else if (msg.includes(CANNOT_RECEIVE_XDAI)) {
        friendly = 'This address cannot receive xDAI: it is a contract that refuses plain transfers. Nothing was sent.'
      } else if (msg.includes('UNPREDICTABLE_GAS_LIMIT')) {
        friendly = 'Transaction failed — make sure no other Bee node is running on the same port.'
      } else if (msg && !friendlyChainError(msg)) {
        friendly = msg
      }
      context.status = 500
      context.body = { message: friendly }
    }
  })

  router.post('/chequebook-withdraw', async context => {
    const requested = parseChequebookAmount(context.request.body)

    if (requested === null) {
      context.status = 400
      context.body = { message: 'amount must be a whole number above zero' }

      return
    }

    try {
      const result = await makeBee().chequebook.getBalance()
      const available = result.availableBalance.toPLURBigInt()

      if (requested > available) {
        context.status = 400
        context.body = { message: 'Insufficient chequebook balance' }

        return
      }

      const beePassword = readConfigYaml().password as string | undefined
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }

      if (beePassword) headers.Authorization = `Bearer ${beePassword}`

      // Before it is sent: the refill check must not answer this withdrawal
      // with a deposit out of the wallet the user is about to send from.
      pauseChequebookRefill()

      // The checked number, not the text that was sent.
      // Bee answers when the transaction is sent, not when it is mined; 30 s as
      // for the monitor's deposit (chequebook-monitor.ts).
      const res = await fetchWithTimeout(
        `http://127.0.0.1:1633/chequebook/withdraw?amount=${requested.toString()}`,
        { method: 'POST', headers },
        30_000,
      )

      if (!res.ok) {
        const text = await res.text()
        throw new Error(text || `Bee returned ${res.status}`)
      }

      const data = await res.json()
      context.body = { success: true, transactionHash: data.transactionHash }
    } catch (error) {
      logger.error(error)
      context.status = 500
      context.body = { message: (error as Error).message || 'Failed to withdraw from chequebook' }
    }
  })

  app.use(router.routes())
  app.use(router.allowedMethods())
  // This computer only (both loopback families: the dashboard opens
  // http://localhost, which a browser may resolve to either; Bee's RPC uses
  // 127.0.0.1). Listening on every interface put the /bee-api proxy — the
  // whole Bee API, no key — on the Wi-Fi.
  const callback = app.callback()

  for (const host of ['127.0.0.1', '::1']) {
    const server = createServer(callback)

    server.on('error', error => {
      // No IPv6 on this system: 127.0.0.1 is enough. Without 127.0.0.1 there
      // is no dashboard — fail loudly, as app.listen did.
      if (host !== '::1') throw error
      logger.warn(`Not listening on [::1]:${port.value}: ${error.message}`)
    })
    server.listen(port.value, host)
    subscribeLogServerRequests(server)
  }
}

/** Writes a feed update with the node's key; returns the permanent address (feed-update.ts). */
async function createFeedUpdate(topicHex: string, referenceHex: string, stampId: string): Promise<string> {
  return writeFeedUpdate(makeBee(), await getPrivateKey(), topicHex, referenceHex, stampId)
}

/**
 * #139: a top-up sent through the /bee-api proxy by something other than the
 * dashboard (a script, curl). The dashboard's own "Extend drive" goes through
 * POST /extend-drive, which records the payment itself; auto-extend calls Bee
 * directly and records its own charge-executed event — no double counting.
 * The batch lookup supplies the depth for the exact cost and the drive's name.
 */
async function observeProxiedTopup(method: string, beePath: string): Promise<void> {
  const match = method === 'PATCH' && /^\/stamps\/topup\/([0-9a-fA-F]{64})\/(\d+)$/.exec(beePath)

  if (!match) return

  try {
    const batch = await makeBee().stamp.get(match[1])

    recordPurchase({
      kind: 'topup',
      batchId: match[1],
      label: batch.label || undefined,
      amountPlur: purchaseCostPlur(match[2], batch.depth),
    })
  } catch (error) {
    logger.info(`could not record topup for activity labels: ${error}`)
  }
}

/** A Bee answer that wasn't OK, with its status (the route passes it on). */
class BeeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

function beeStatus(error: unknown): number | undefined {
  return error instanceof BeeHttpError ? error.status : undefined
}

/** The Bee calls that move an encrypted drive's ACT head (act-head.ts). Bee's ACT endpoints need the API password. */
// Time limits for the encrypted-drive calls, which had none: a Bee that hangs
// left the request (and the dashboard's spinner) waiting for ever. The same
// two limits as the /bee-api proxy: short for a control call, long for a
// file's bytes (the limit covers the whole transfer, not only the first byte).
const ACT_CONTROL_TIMEOUT_MS = 5 * 60_000
const ACT_TRANSFER_TIMEOUT_MS = 60 * 60_000

async function actControlFetch(url: string, options: RequestInit = {}): Promise<Response> {
  return fetchWithTimeout(url, options, ACT_CONTROL_TIMEOUT_MS)
}

async function actTransferFetch(url: string, headers: Record<string, string>): Promise<Response> {
  return fetchWithTimeout(url, { headers, redirect: 'follow' }, ACT_TRANSFER_TIMEOUT_MS)
}

function makeActBee(): ActBee {
  const authHeaders = (): Record<string, string> => {
    const beePassword = readConfigYaml().password as string | undefined

    return beePassword ? { Authorization: `Bearer ${beePassword}` } : {}
  }

  return {
    async createGrantees(stampId, grantees, historyRef) {
      const response = await actControlFetch('http://127.0.0.1:1633/grantee', {
        method: 'POST',
        headers: {
          ...authHeaders(),
          'Content-Type': 'application/json',
          'swarm-postage-batch-id': stampId,
          ...(historyRef ? { 'swarm-act-history-address': historyRef } : {}),
        },
        body: JSON.stringify({ grantees }),
      })

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        throw new BeeHttpError(`Create grantees failed: ${response.status} ${errBody}`, response.status)
      }
      const result = (await response.json()) as { ref?: string; historyref?: string }
      const newHistoryRef = response.headers.get('swarm-act-history-address') || result.historyref

      // An empty history kept as the drive's head would cut the chain for
      // everyone who has access — fail here, like patchGrantees does.
      if (!result.ref || !newHistoryRef) throw new Error('Bee returned no grantee list or history')

      return { ref: result.ref, historyRef: newHistoryRef }
    },
    // Plain fetch, not bee-js: Bee 2.8.4 answers with an 81-byte list reference
    // (#5744), which Nook keeps and passes on as a plain string. bee-js 14 has
    // its own type for it (ActReference); before 14 it failed on the answer
    // after Bee had already made the change.
    async patchGrantees(stampId, granteeRef, historyRef, add, revoke) {
      const keys = (list?: string[]) => (list ?? []).map(key => new PublicKey(key).toCompressedHex())
      const response = await actControlFetch(`http://127.0.0.1:1633/grantee/${encodeURIComponent(granteeRef)}`, {
        method: 'PATCH',
        headers: {
          ...authHeaders(),
          'Content-Type': 'application/json',
          'swarm-postage-batch-id': stampId,
          'swarm-act-history-address': historyRef,
        },
        body: JSON.stringify({ add: keys(add), revoke: keys(revoke) }),
      })

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        throw new BeeHttpError(`Update grantees failed: ${response.status} ${errBody}`, response.status)
      }
      const result = (await response.json()) as { ref?: string; historyref?: string }

      if (!result.ref || !result.historyref) throw new Error('Bee returned no grantee list or history')

      return { ref: result.ref, historyRef: result.historyref }
    },
    async listGrantees(granteeRef) {
      const response = await actControlFetch(`http://127.0.0.1:1633/grantee/${encodeURIComponent(granteeRef)}`, {
        headers: authHeaders(),
      })

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        throw new BeeHttpError(`Get grantees failed: ${response.status} ${errBody}`, response.status)
      }
      const keys = (await response.json()) as string[]

      // The same form bee-js gave the dashboard before.
      return keys.map(key => new PublicKey(key).toString())
    },
    async uploadActBytes(stampId, data, historyRef) {
      const response = await actControlFetch('http://127.0.0.1:1633/bytes', {
        method: 'POST',
        headers: {
          ...authHeaders(),
          'swarm-postage-batch-id': stampId,
          // Direct upload so the shared metadata (and a new history's own
          // chunks) reach the network's storers; deferred stays local-only and
          // a grantee on another node can't retrieve it.
          'swarm-deferred-upload': 'false',
          'swarm-act': 'true',
          'Content-Type': 'application/octet-stream',
          ...(historyRef ? { 'swarm-act-history-address': historyRef } : {}),
        },
        body: new Uint8Array(data),
      })

      if (!response.ok) throw new BeeHttpError(`ACT upload failed: ${response.statusText}`, response.status)
      const result = (await response.json()) as { reference: string }

      return { reference: result.reference, historyRef: response.headers.get('swarm-act-history-address') ?? '' }
    },
  }
}

function makeBee(): Bee {
  const beePassword = readConfigYaml().password as string | undefined
  const requestOptions = beePassword ? { headers: { Authorization: `Bearer ${beePassword}` } } : {}

  return new Bee('http://127.0.0.1:1633', requestOptions)
}

async function getPrivateKey(): Promise<string> {
  const v3 = await readFile(getPath(path.join('data-dir', 'keys', 'swarm.key')), 'utf-8')
  const wallet = await Wallet.fromV3(v3, readWalletPasswordOrThrow())
  const privateKeyString = wallet.getPrivateKeyString()

  return privateKeyString
}
