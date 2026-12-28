import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  File,
  FolderOpen,
  FolderPlus,
  Globe,
  HardDrive,
  Lock,
  MoreVertical,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Rss,
  Search,
  Share2,
  Upload,
  Users,
  X,
} from 'lucide-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import React, { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useAccount } from 'wagmi'
import {
  beeApi,
  calcStampCost,
  depthToBytes,
  depthToCapacity,
  DURATION_PRESETS,
  getBeeUrl,
  swarmContentUrl,
  plurToBzz,
  SIZE_PRESETS,
  stampFillRatio,
  driveSizeLabel,
  topicFromString,
  waitForRetrievable,
  waitWhileBeeDown,
  type Stamp,
} from '../api/bee'
import { type AutoExtendEntry, serverApi } from '../api/server'
import {
  useAddresses,
  useBuyStamp,
  useChainState,
  useCreateReclaimable,
  useDriveUsage,
  useReclaimableDrives,
  useStamps,
  useWallet,
} from '../api/queries'
import { useAppStore } from '../store/app'
import { etaText, followTagPropagation, type TransferEntry, useTransfersStore } from '../store/transfers'
import PropagationVisual from '../components/PropagationVisual'
import { useDerivedKey } from '../hooks/useDerivedKey'
import { useDriveMetadata } from '../hooks/useDriveMetadata'
import { useSharedDrives } from '../hooks/useSharedDrives'
import { classicDriveStamps, findReclaimableDrive, reclaimableIdSet } from '../lib/system-stamp'
import { useUploadHistory, type DriveFolder, type UploadRecord } from '../hooks/useUploadHistory'
import { republishDrive } from '../lib/republish'
import {
  detectIndexDocument,
  fileListToEntries,
  readDroppedDirectory,
  totalSize,
  type FileEntry,
} from '../utils/directory'
import AddSharedDriveModal from '../components/AddSharedDriveModal'
import ENSModal from '../components/ENSModal'
import { ExpiredDriveRow, ReclaimableDriveCard, ReclaimableDriveView } from '../components/ReclaimableDrive'
import FolderCard from '../components/FolderCard'
import ShareModal from '../components/ShareModal'
import { Switch } from '../components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '../components/ui/tabs'
import { useSidebar } from '../components/ui/sidebar'
import { friendlyError } from '../lib/friendly-error'
import { type DriveSpace, driveSpace, fitsInDrive } from '../lib/drive-space'
import { extendPlan } from '../lib/extend-plan'
import { growingTo, useDriveResize } from '../store/drive-resize'
import { useAddingTime } from '../hooks/useAddingTime'
import { sendDriveOps, toPatch, useDriveDataStore } from '../store/drive-data'
import { formatBytes } from '../lib/format-bytes'
import { isDriveFullError, withUploadRetries } from '../lib/upload-retry'
import {
  rowStatusLabel,
  savingLabel,
  UPLOAD_ENCRYPTED,
  UPLOAD_PAUSED,
  UPLOAD_RESUMING,
  waitLabel,
  UPLOAD_STEP_LOCAL,
  UPLOAD_STEP_NETWORK,
} from '../lib/transfer-labels'

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Why "used" can read higher than the sum of your files: it shows network
// storage RESERVED (chunk + version overhead, quantized to bucket slots), not
// logical file bytes. On small drives the smallest step is capacity/32.
// How full, as Bee measures it (R7-6): a drive is full when its fullest part
// is, so this can differ from what the files add up to — which the file count
// shows next to it.
const USAGE_TOOLTIP =
  'Used is everything this drive stores on the network, including folder indexes and older versions of a website.'

function timeUntil(ms: number): { label: string; urgent: boolean } {
  const diff = ms - Date.now()

  if (diff <= 0) return { label: 'Expired', urgent: true }
  const days = Math.floor(diff / 86_400_000)

  if (days === 0) return { label: 'Today', urgent: true }

  if (days <= 7) return { label: `${days}d left`, urgent: true }

  if (days < 30) return { label: `${days}d left`, urgent: false }

  return { label: `${Math.floor(days / 30)}mo left`, urgent: false }
}

function ttlToDays(seconds: number): string {
  const d = Math.floor(seconds / 86400)

  if (d <= 0) return '<1d'

  if (d < 365) return `${d}d`

  return `${Math.floor(d / 365)}y`
}

function ttlColor(seconds: number): string {
  if (seconds < 7 * 86400) return '#ef4444'

  if (seconds < 30 * 86400) return '#f59e0b'

  return '#4ade80'
}

function isImageFile(name: string): boolean {
  return /\.(jpe?g|png|gif|webp|svg)$/i.test(name)
}

async function downloadFromSwarm(
  hash: string,
  filename: string,
  onProgress?: (pct: number) => void,
  actOptions?: { actPublisher: string; actHistoryRef: string },
) {
  const blob = actOptions
    ? await beeApi.downloadFileWithACT(hash, actOptions.actPublisher, actOptions.actHistoryRef, onProgress)
    : await beeApi.downloadFile(hash, onProgress)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  // Delayed revoke: revoking synchronously can abort a large-blob save the
  // browser hasn't started reading yet.
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Time with Bee stopped is a pause, not part of the 60 s wait (R8-3). */
async function pollStampUsable(
  id: string,
  onPhase?: (p: string) => void,
  onBeeWait?: (wait: 'node' | 'resuming') => void,
): Promise<void> {
  let elapsed = 0

  while (elapsed < 60) {
    let paused = false

    onPhase?.(`Waiting for drive to be ready… ${elapsed > 0 ? `(${elapsed}s)` : ''}`.trim())
    try {
      const s = await beeApi.getStamp(id)

      if (s.usable) return
    } catch {
      // not yet confirmed — or Bee is down (then it's a pause, not waiting)
      if (await waitWhileBeeDown(onBeeWait)) paused = true
    }

    if (!paused) {
      await new Promise(r => setTimeout(r, 2000))
      elapsed += 2
    }
  }
  throw new Error('Drive did not become ready. Please try again.')
}

// ─── PlanButton ────────────────────────────────────────────────────────────────

function PlanButton({ label, selected, onClick }: { label: string; selected: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="px-4 py-2 rounded-lg border text-sm font-medium transition-all"
      style={{
        borderColor: selected ? 'rgb(var(--accent))' : 'rgb(var(--border))',
        backgroundColor: selected ? 'rgba(247,104,8,0.08)' : 'rgb(var(--bg-surface))',
        color: selected ? 'rgb(var(--fg))' : 'rgb(var(--fg-muted))',
      }}
    >
      {label}
    </button>
  )
}

// ─── ExpiryBar ────────────────────────────────────────────────────────────────

/**
 * Time left on a FIXED one-year scale (R3-6), matching the deletable-drive
 * card: same time left ⇒ same bar, whatever the file's upload date. Files on
 * a drive expire together, so a per-file lifetime ratio only confused.
 */
function ExpiryBar({ expiresAt }: { expiresAt: number }) {
  const daysLeft = (expiresAt - Date.now()) / 86_400_000
  const pct = Math.max(2, Math.min(100, (daysLeft / 365) * 100))
  const urgent = daysLeft <= 7

  return (
    <div className="h-1 rounded-full overflow-hidden w-24" style={{ backgroundColor: 'rgb(var(--border))' }}>
      <div
        className="h-full rounded-full transition-all"
        style={{ width: `${pct}%`, backgroundColor: urgent ? '#ef4444' : '#4ade80' }}
      />
    </div>
  )
}

// ─── BuyDriveModal ─────────────────────────────────────────────────────────────

function BuyDriveModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated?: (batchId: string, encrypted: boolean) => void
}) {
  const { data: chainState } = useChainState()
  const { data: wallet } = useWallet()
  const buyStamp = useBuyStamp()
  const createReclaimable = useCreateReclaimable()
  const { isConnected } = useAccount()

  const [driveName, setDriveName] = useState('')
  const [sizeIdx, setSizeIdx] = useState(0)
  const [durationIdx, setDurationIdx] = useState(1)
  const [isEncrypted, setIsEncrypted] = useState(false)
  const [isReclaimable, setIsReclaimable] = useState(false)
  const [keepAlive, setKeepAlive] = useState(false)
  // Auto-extend duration (#129): defaults to the purchase duration until the
  // user explicitly picks one (null = follow the purchase choice above).
  const [keepAliveIdx, setKeepAliveIdx] = useState<number | null>(null)
  const [buying, setBuying] = useState(false)
  const [buyDone, setBuyDone] = useState(false)
  const [buyError, setBuyError] = useState<string | null>(null)

  const selectedSize = SIZE_PRESETS[sizeIdx]
  const selectedDuration = DURATION_PRESETS[durationIdx]
  const keepAliveDuration = keepAliveIdx === null ? selectedDuration : DURATION_PRESETS[keepAliveIdx]
  const cost = chainState
    ? calcStampCost(
        selectedSize.depth,
        selectedDuration.months,
        chainState.currentPrice,
        chainState.minimumValidityBlocks,
      )
    : null
  const bzzBalance = wallet ? Number(plurToBzz(wallet.bzzBalance)) : null
  const canAfford = cost && bzzBalance !== null ? bzzBalance >= Number(cost.bzzCost) : true

  async function doBuy() {
    if (!cost || !driveName.trim()) return

    // TODO: re-enable when metadata feeds are wired up
    // if (isEncrypted) {
    //   const derivedSigner = await signIn()
    //   if (!derivedSigner) {
    //     setBuyError('Sign in with Swarm ID to create encrypted drives')
    //     return
    //   }
    // }

    setBuying(true)
    setBuyError(null)
    try {
      let newBatchId: string

      if (isReclaimable) {
        // Reclaimable drives are created and registered server-side (#99);
        // their files live in the server ledger, so no local metadata to save.
        const result = await createReclaimable.mutateAsync({
          amount: cost.amount,
          depth: selectedSize.depth,
          encrypted: isEncrypted,
          label: driveName.trim(),
          autoExtendMonths: keepAlive ? keepAliveDuration.months : undefined,
        })

        newBatchId = result.batchID
      } else {
        const result = await buyStamp.mutateAsync({
          amount: cost.amount,
          depth: selectedSize.depth,
          immutable: true,
          label: driveName.trim(),
          encrypted: isEncrypted,
          autoExtendMonths: keepAlive ? keepAliveDuration.months : undefined,
        })

        newBatchId = result.batchID
        // Save encrypted flag immediately (ACT grantee setup deferred to first upload
        // because the stamp isn't usable yet at this point — it needs on-chain confirmation)
        onCreated?.(result.batchID, isEncrypted)
      }

      // Auto-extend opt-in (#129): register with the purchase duration.
      // Best-effort — a failure here must not read as a failed purchase; the
      // Extend modal can set it later.
      if (keepAlive) {
        serverApi.setAutoExtend(newBatchId, true, keepAliveDuration.months).catch(() => undefined)
      }
      setBuyDone(true)
      setTimeout(() => {
        setBuyDone(false)
        onClose()
      }, 1500)
    } catch (err) {
      setBuyError(err instanceof Error ? err.message : 'Purchase failed')
    } finally {
      setBuying(false)
    }
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
      onClick={() => {
        if (!buying && !buyDone) onClose()
      }}
    >
      <div
        className="rounded-xl border p-6 w-96 space-y-5 max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto"
        style={{ backgroundColor: 'rgb(var(--bg-surface))' }}
        onClick={e => e.stopPropagation()}
      >
        <p className="text-sm font-semibold">New drive</p>

        {/* Freeze every input once the purchase is running — the drive is
            created with the values from the moment Create was pressed, and a
            live checkbox mid-"Creating…" suggests otherwise (finding #10). */}
        <fieldset disabled={buying || buyDone} className="space-y-5 border-0 m-0 p-0 min-w-0">
          {/* Name */}
          <div>
            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'rgb(var(--fg-muted))' }}>
              Drive name <span style={{ color: '#ef4444' }}>*</span>
            </p>
            <input
              type="text"
              value={driveName}
              onChange={e => setDriveName(e.target.value)}
              placeholder="e.g. Website backup, Photos 2024…"
              className="w-full rounded-lg border px-3 py-2 text-sm focus:outline-none"
              style={{ backgroundColor: 'rgb(var(--bg))', color: 'rgb(var(--fg))' }}
              autoFocus
            />
          </div>

          {/* Size */}
          <div>
            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'rgb(var(--fg-muted))' }}>
              Size
            </p>
            <div className="flex flex-wrap gap-2">
              {SIZE_PRESETS.map((s, i) => (
                <PlanButton key={s.label} label={s.label} selected={sizeIdx === i} onClick={() => setSizeIdx(i)} />
              ))}
            </div>
          </div>

          {/* Duration */}
          <div>
            <p className="text-xs uppercase tracking-widest mb-2" style={{ color: 'rgb(var(--fg-muted))' }}>
              Duration
            </p>
            <div className="flex flex-wrap gap-2">
              {DURATION_PRESETS.map((d, i) => (
                <PlanButton
                  key={d.label}
                  label={d.label}
                  selected={durationIdx === i}
                  onClick={() => setDurationIdx(i)}
                />
              ))}
            </div>
          </div>

          {/* Encrypt */}
          <label className="flex items-start gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={isEncrypted}
              onChange={e => setIsEncrypted(e.target.checked)}
              className="mt-0.5 accent-orange-500"
            />
            <div>
              <p className="text-xs font-medium">Encrypt this drive</p>
              <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                {isReclaimable
                  ? 'Files on this drive are encrypted so only your node can read them.'
                  : 'Files on this drive are encrypted. You can share access with others.'}
              </p>
            </div>
          </label>

          {/* Reclaimable (#99) */}
          <label className="flex items-start gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={isReclaimable}
              onChange={e => setIsReclaimable(e.target.checked)}
              className="mt-0.5 accent-orange-500"
            />
            <div>
              <p className="text-xs font-medium">
                Deletable files{' '}
                <span
                  className="px-1 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide align-middle"
                  style={{ backgroundColor: 'rgba(74,222,128,0.12)', color: '#4ade80' }}
                >
                  Beta
                </span>
              </p>
              <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                Deleting a file gives you its space back. These drives can't be shared with others (yet).
              </p>
            </div>
          </label>

          {/* Auto-extend (#129) */}
          <label className="flex items-start gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={keepAlive}
              onChange={e => setKeepAlive(e.target.checked)}
              className="mt-0.5 accent-orange-500"
            />
            <div className="flex-1">
              <p className="text-xs font-medium">Auto-extend</p>
              <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                {keepAlive
                  ? `Extends by ${keepAliveDuration.label.toLowerCase()} whenever less than 10 days remain, paid from your wallet. Change anytime under Extend drive.`
                  : 'Extends the drive before it expires, paid from your wallet.'}
              </p>
              {keepAlive && (
                <div className="grid grid-cols-4 gap-2 mt-2">
                  {DURATION_PRESETS.map((d, i) => {
                    const selected = (keepAliveIdx === null ? durationIdx : keepAliveIdx) === i

                    return (
                      <button
                        key={d.label}
                        type="button"
                        onClick={e => {
                          e.preventDefault()
                          setKeepAliveIdx(i)
                        }}
                        className="px-2 py-1.5 rounded-lg border text-xs transition-all"
                        style={{
                          borderColor: selected ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                          backgroundColor: selected ? 'rgba(247,104,8,0.08)' : 'transparent',
                          color: selected ? 'rgb(var(--fg))' : 'rgb(var(--fg-muted))',
                        }}
                      >
                        {d.label}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </label>
        </fieldset>

        {/* TODO: re-enable when metadata feeds are wired up */}
        {/* {isEncrypted && !isConnected && <WalletGate />} */}

        {/* Cost */}
        {cost && (
          <p className="text-sm">
            <span style={{ color: 'rgb(var(--fg-muted))' }}>Estimated cost: </span>
            <span className="font-semibold">{cost.bzzCost} BZZ</span>
            {!canAfford && !buying && !buyDone && (
              <span className="ml-2 text-xs" style={{ color: '#ef4444' }}>
                Insufficient BZZ
              </span>
            )}
          </p>
        )}

        <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
          Storage is funded upfront. You can extend the drive anytime before it expires.
        </p>

        {buyError && (
          <p className="text-xs" style={{ color: '#ef4444' }}>
            {buyError}
          </p>
        )}

        <div className="flex gap-3">
          <button
            onClick={onClose}
            disabled={buying}
            className="flex-1 py-2 rounded-lg text-sm disabled:opacity-40"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            Cancel
          </button>
          <button
            onClick={doBuy}
            disabled={buying || !cost || !canAfford || buyDone || !driveName.trim()}
            className="flex-1 py-2 rounded-lg text-sm font-semibold disabled:opacity-40 flex items-center justify-center gap-2"
            style={{
              backgroundColor: buyDone ? 'rgba(74,222,128,0.15)' : 'rgb(var(--accent))',
              color: buyDone ? '#4ade80' : '#fff',
            }}
          >
            {buying && <RefreshCw size={13} className="animate-spin" />}
            {/* eslint-disable-next-line no-nested-ternary */}
            {buyDone ? 'Drive created!' : buying ? 'Creating…' : 'Create drive'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── ExtendModal ───────────────────────────────────────────────────────────────

function ExtendModal({
  stamp,
  onClose,
  deletable = false,
}: {
  stamp: Stamp
  onClose: () => void
  deletable?: boolean
}) {
  const [capacityEnabled, setCapacityEnabled] = useState(false)
  const [capacityIdx, setCapacityIdx] = useState(0)
  const [durationEnabled, setDurationEnabled] = useState(false)
  const [durationIdx, setDurationIdx] = useState(0)
  const [extendError, setExtendError] = useState<string | null>(null)
  // The payment went through but the size did not (yet) change. From then on
  // the button only closes — pressing it again must not pay again.
  const [paidNotice, setPaidNotice] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const { data: chainState } = useChainState()
  const { data: wallet } = useWallet()
  const queryClient = useQueryClient()
  // The drive's size on chain. Bee can keep filling it at an older, smaller
  // size after a restart, and every charge follows the chain — so nothing is
  // bought until this is known (see lib/extend-plan.ts).
  const { data: chainBatch, isError: chainError } = useQuery({
    queryKey: ['bee', 'batch', stamp.batchID],
    queryFn: async () => beeApi.getBatch(stamp.batchID),
    retry: false,
  })
  const chainDepth = chainBatch?.depth ?? null
  const realDepth = Math.max(stamp.depth, chainDepth ?? stamp.depth)

  // Capacity options: only sizes strictly larger than the drive's current one
  // (a deeper depth always holds more, so this keeps only real upgrades).
  // Deletable drives never change size: their slot ledger is laid out for the
  // drive's depth, and a dilute would hand out slots it doesn't track. Nook's
  // server refuses it as well (POST /extend-drive, 409).
  const capacityOptions = deletable
    ? []
    : SIZE_PRESETS.filter(s => s.depth > realDepth && depthToBytes(s.depth) > depthToBytes(realDepth))

  // Auto-extend (#129) — STAGED like the other sections: nothing applies
  // until the footer button, so Cancel means cancel and the button label can
  // say exactly what will happen. (An instant-save section here is what made
  // the first design's purchase button look broken.)
  const [autoEnabled, setAutoEnabled] = useState(false)
  const [autoIdx, setAutoIdx] = useState(1)
  const [autoLoaded, setAutoLoaded] = useState(false)
  const [autoInfo, setAutoInfo] = useState<AutoExtendEntry | null>(null)
  const autoOriginal = useRef<{ enabled: boolean; idx: number }>({ enabled: false, idx: 1 })

  useEffect(() => {
    serverApi
      .getAutoExtend()
      .then(({ settings }) => {
        const entry = settings[stamp.batchID.toLowerCase()]

        if (entry) {
          const i = DURATION_PRESETS.findIndex(d => d.months === entry.months)

          setAutoEnabled(entry.enabled)

          if (i >= 0) setAutoIdx(i)
          setAutoInfo(entry)
          autoOriginal.current = { enabled: entry.enabled, idx: i >= 0 ? i : 1 }
        }
        setAutoLoaded(true)
      })
      .catch(() => setAutoLoaded(true))
  }, [stamp.batchID])

  const autoDirty =
    autoLoaded &&
    (autoEnabled !== autoOriginal.current.enabled || (autoEnabled && autoIdx !== autoOriginal.current.idx))

  const plan = extendPlan({
    beeDepth: stamp.depth,
    chainDepth: chainDepth ?? stamp.depth,
    targetDepth: capacityEnabled && capacityOptions[capacityIdx] ? capacityOptions[capacityIdx].depth : null,
    batchTTL: stamp.batchTTL,
    extendMonths: durationEnabled ? DURATION_PRESETS[durationIdx].months : 0,
    currentPrice: chainState?.currentPrice ?? '0',
  })
  const willDilute = plan.willDilute
  // One number for the user, however it splits between buying back the time
  // a bigger size halves and the months they picked.
  const cost =
    chainState && plan.topupAmount !== null && plan.totalPlur !== null
      ? { topupAmount: plan.topupAmount, bzzCost: plurToBzz(plan.totalPlur.toString()) }
      : null

  const bzzBalance = wallet ? Number(plurToBzz(wallet.bzzBalance)) : null
  const canAfford = cost && bzzBalance !== null ? bzzBalance >= Number(cost.bzzCost) : true
  const purchaseStaged = willDilute || plan.topupAmount !== null
  const nothingStaged = !purchaseStaged && !autoDirty
  // A purchase waits for the chain's size (a wrong size means a wrong charge).
  const chainUnknown = chainDepth === null
  // The primary button is NEVER a grey dead-end: with nothing staged it's an
  // enabled "Done" that just closes. It always says what pressing it does.
  const canSubmit = Boolean(paidNotice) || nothingStaged || (purchaseStaged ? canAfford && !chainUnknown : true)

  const buttonLabel = paidNotice
    ? 'Done'
    : submitting
      ? purchaseStaged
        ? 'Extending…'
        : 'Saving…'
      : nothingStaged
        ? 'Done'
        : purchaseStaged && autoDirty
          ? 'Extend & save'
          : purchaseStaged
            ? 'Extend drive'
            : 'Save'

  async function doApply() {
    if (!canSubmit || submitting) return

    if (nothingStaged || paidNotice) {
      onClose()

      return
    }
    setExtendError(null)
    setSubmitting(true)
    let paying = false
    let paid = false

    try {
      let notice: string | null = null

      if (purchaseStaged && cost) {
        paying = true
        // Done by Nook's server (src/manual-extend.ts): it pays for the time
        // first (the per-chunk amount is already scaled for the size change,
        // see extend-plan), puts the payment on record, then changes the size.
        // It also saves the new size in Bee once Bee shows it (depth-save.ts),
        // so a restart can't bring the old size back.
        const result = await serverApi.extendDrive(stamp.batchID, cost.topupAmount, willDilute ? plan.depth : undefined)

        // 'pending': sent, not confirmed yet — it usually lands, so the card
        // shows the drive growing. 'failed': the size stays as it is.
        if (willDilute && result.resized !== 'failed') useDriveResize.getState().start(stamp.batchID, plan.depth)
        // Time only: the card keeps the old days left for some seconds, so it
        // says "Extending…" until Bee shows the new ones. (With a size change
        // the size note already covers the wait.)
        else if (!willDilute) useDriveResize.getState().startTime(stamp.batchID, stamp.batchTTL)

        // Paid. Whatever fails after this line, the window must not offer
        // the same purchase again: unstage it.
        paying = false
        paid = true
        setCapacityEnabled(false)
        setDurationEnabled(false)

        if (result.resized === 'pending' || result.resized === 'failed') {
          notice = result.message ?? 'The payment went through, but the size has not changed.'
          // Set now: it must stay on screen even if saving the setting below fails.
          setPaidNotice(notice)
        }
        queryClient.refetchQueries({ queryKey: ['bee', 'stamps'] })
        queryClient.refetchQueries({ queryKey: ['bee', 'wallet'] })
        queryClient.invalidateQueries({ queryKey: ['server', 'wallet-activity'] })
      }

      if (autoDirty) {
        await serverApi.setAutoExtend(stamp.batchID, autoEnabled, DURATION_PRESETS[autoIdx].months)
        queryClient.invalidateQueries({ queryKey: ['server', 'auto-extend'] })
      }

      if (!notice) onClose()
    } catch (err: any) {
      // The server's own words: "still being confirmed — don't repeat it yet"
      // for a payment of unknown fate, "Not enough xBZZ" for a refused one.
      const message = err?.message ?? 'Failed to extend drive.'

      if (paying && err?.pending === true) {
        // The payment may be on its way. Like a paid one: the window offers
        // only Done, so a second press cannot pay again.
        setCapacityEnabled(false)
        setDurationEnabled(false)
        setPaidNotice(message)
      } else {
        setExtendError(
          paid && !paying
            ? `The drive was extended and paid for. Only the automatic extension setting was not saved: ${message}`
            : message,
        )
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div
        className="rounded-xl border p-6 w-96 space-y-5 max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto"
        style={{ backgroundColor: 'rgb(var(--bg-surface))' }}
        onClick={e => e.stopPropagation()}
      >
        <div>
          <p className="text-sm font-semibold">Extend drive</p>
          <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
            {stamp.label || `${stamp.batchID.slice(0, 20)}…`}
          </p>
          <p className="text-xs mt-0.5" style={{ color: 'rgb(var(--fg-muted))' }}>
            {depthToCapacity(realDepth)} · {Math.floor(stamp.batchTTL / 86400)} days remaining
          </p>
          {plan.beeBehind && (
            <p className="text-[11px] mt-2 leading-snug" style={{ color: '#b45309' }}>
              On the network this drive is already {depthToCapacity(realDepth)}, but your node still fills it as{' '}
              {depthToCapacity(stamp.depth)}. Adding space puts that right.
            </p>
          )}
        </div>

        <div>
          <label className="flex items-center justify-between mb-2 cursor-pointer">
            <span className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--fg-muted))' }}>
              Add space
            </span>
            <Switch
              checked={capacityEnabled}
              onCheckedChange={setCapacityEnabled}
              disabled={capacityOptions.length === 0}
            />
          </label>
          {capacityEnabled && capacityOptions.length > 0 && (
            <div className="grid grid-cols-3 gap-2">
              {capacityOptions.map((s, i) => (
                <button
                  key={s.label}
                  onClick={() => setCapacityIdx(i)}
                  className="px-3 py-2 rounded-lg border text-sm transition-all"
                  style={{
                    borderColor: capacityIdx === i ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                    backgroundColor: capacityIdx === i ? 'rgba(247,104,8,0.08)' : 'transparent',
                    color: capacityIdx === i ? 'rgb(var(--fg))' : 'rgb(var(--fg-muted))',
                  }}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          {capacityOptions.length === 0 && (
            <p className="text-[11px]" style={{ color: 'rgb(var(--fg-muted))' }}>
              {deletable
                ? 'Deletable drives keep their size — delete files to free space, or create a new drive.'
                : 'Drive is already at the maximum size.'}
            </p>
          )}
        </div>

        <div>
          <label className="flex items-center justify-between mb-2 cursor-pointer">
            <span className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--fg-muted))' }}>
              Add time
            </span>
            <Switch checked={durationEnabled} onCheckedChange={setDurationEnabled} />
          </label>
          {durationEnabled && (
            <div className="grid grid-cols-2 gap-2">
              {DURATION_PRESETS.map((d, i) => (
                <button
                  key={d.label}
                  onClick={() => setDurationIdx(i)}
                  className="px-3 py-2 rounded-lg border text-sm transition-all"
                  style={{
                    borderColor: durationIdx === i ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                    backgroundColor: durationIdx === i ? 'rgba(247,104,8,0.08)' : 'transparent',
                    color: durationIdx === i ? 'rgb(var(--fg))' : 'rgb(var(--fg-muted))',
                  }}
                >
                  {d.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Auto-renew (#129) — staged with the rest, applied by the button.
            Divider (#19): the two above are one-time actions; this is a
            standing arrangement. */}
        <div className="h-px" style={{ backgroundColor: 'rgb(var(--border))' }} />
        <div>
          <label className="flex items-center justify-between mb-2 cursor-pointer">
            <span className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--fg-muted))' }}>
              Auto-extend
            </span>
            <Switch checked={autoEnabled} onCheckedChange={setAutoEnabled} disabled={!autoLoaded} />
          </label>
          {autoEnabled && (
            <>
              <div className="grid grid-cols-2 gap-2">
                {DURATION_PRESETS.map((d, i) => (
                  <button
                    key={d.label}
                    onClick={() => setAutoIdx(i)}
                    className="px-3 py-2 rounded-lg border text-sm transition-all"
                    style={{
                      borderColor: autoIdx === i ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                      backgroundColor: autoIdx === i ? 'rgba(247,104,8,0.08)' : 'transparent',
                      color: autoIdx === i ? 'rgb(var(--fg))' : 'rgb(var(--fg-muted))',
                    }}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
              <p className="text-[11px] mt-2" style={{ color: 'rgb(var(--fg-muted))' }}>
                Adds {DURATION_PRESETS[autoIdx].label.toLowerCase()} whenever less than 10 days remain, paid from your
                wallet. Nook must be running for this to happen.
              </p>
            </>
          )}
          {autoInfo?.lastExtendedAt && (
            <p className="text-[11px] mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
              Last extended automatically {new Date(autoInfo.lastExtendedAt).toLocaleDateString()}
            </p>
          )}
          {autoEnabled && autoInfo?.lastFailure && (
            <p className="text-[11px] mt-1" style={{ color: '#ef4444' }}>
              Last attempt failed: {autoInfo.lastFailure.reason}
            </p>
          )}
        </div>

        {purchaseStaged && chainUnknown && (
          <p className="text-xs" style={{ color: chainError ? '#ef4444' : 'rgb(var(--fg-muted))' }}>
            {chainError
              ? 'Can’t check this drive on the network right now — try again in a minute.'
              : 'Checking the drive on the network…'}
          </p>
        )}

        {purchaseStaged && (
          <div className="text-sm space-y-1">
            <p>
              <span style={{ color: 'rgb(var(--fg-muted))' }}>Cost: </span>
              <span className="font-semibold">{cost ? `${cost.bzzCost} BZZ` : 'Free'}</span>
              {cost && !canAfford && (
                <span className="ml-2 text-xs" style={{ color: '#ef4444' }}>
                  Insufficient BZZ
                </span>
              )}
            </p>
          </div>
        )}

        {extendError && (
          <p className="text-xs" style={{ color: '#ef4444' }}>
            {extendError}
          </p>
        )}

        {paidNotice && (
          <p className="text-xs leading-snug" style={{ color: '#b45309' }}>
            {paidNotice}
          </p>
        )}

        <div className="flex gap-3">
          {!paidNotice && (
            <button
              onClick={onClose}
              className="flex-1 py-2 rounded-lg text-sm"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              Cancel
            </button>
          )}
          <button
            onClick={doApply}
            disabled={submitting || !canSubmit}
            className="flex-1 py-2 rounded-lg text-sm font-semibold disabled:opacity-40"
            style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
          >
            {buttonLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── UpdateFeedModal ───────────────────────────────────────────────────────────

/** A new version of a record being published — shown on that record's row. */
function updateTransferId(recordId: string): string {
  return `upd:${recordId}`
}

interface UpdateContent {
  entries: FileEntry[]
  size: number
  indexDocument: string
}

function UpdateFeedModal({ record, onClose }: { record: UploadRecord; onClose: () => void }) {
  const [content, setContent] = useState<UpdateContent | null>(null)
  const [dragging, setDragging] = useState(false)
  const [phase, setPhase] = useState<'select' | 'updating' | 'done'>('select')
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [status, setStatus] = useState(UPLOAD_STEP_LOCAL)
  const [pct, setPct] = useState<number | null>(null)
  // Step 2 (storing on the network) — the modal shows the same visual as the
  // drive's upload panel.
  const [storingTagUid, setStoringTagUid] = useState<number | null>(null)
  const storingTransfer = useTransfersStore(state =>
    storingTagUid === null ? undefined : state.transfers.find(t => t.id === `tag:${storingTagUid}`),
  )
  // Closed with "Keep going in the background": the update finishes anyway
  // and reports through the bell instead.
  const closedRef = useRef(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)

  const { update } = useUploadHistory()
  const isSite = record.type === 'website'
  const subject = isSite ? 'site' : 'file'

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    setDragging(false)

    if (record.type === 'file') {
      const file = e.dataTransfer.files[0]

      if (file) setContent({ entries: [{ path: file.name, file }], size: file.size, indexDocument: '' })

      return
    }
    const item = e.dataTransfer.items[0]

    if (!item) return
    try {
      const { entries } = await readDroppedDirectory(item)
      const index = detectIndexDocument(entries) ?? 'index.html'
      setContent({ entries, size: totalSize(entries), indexDocument: index })
    } catch {
      const file = e.dataTransfer.files[0]

      if (file) setContent({ entries: [{ path: file.name, file }], size: file.size, indexDocument: '' })
    }
  }

  function handleFileInput(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]

    if (file) setContent({ entries: [{ path: file.name, file }], size: file.size, indexDocument: '' })
  }

  function handleDirInput(e: React.ChangeEvent<HTMLInputElement>) {
    if (!e.target.files?.length) return
    const { entries } = fileListToEntries(e.target.files)
    const index = detectIndexDocument(entries) ?? 'index.html'
    setContent({ entries, size: totalSize(entries), indexDocument: index })
  }

  async function doUpdate() {
    if (!content) return
    setPhase('updating')
    setError(null)
    setPct(0)
    const stampId = record.driveId
    // Same as a first upload (R7-2): a global transfer from the first byte, so
    // the sidebar shows it from any page; the tag entry takes over once the
    // new version is on this node. Its own id kind — it shows on the site's
    // row, not as a new in-progress row.
    const upId = updateTransferId(record.id)
    const transfers = useTransfersStore.getState()

    transfers.begin({
      id: upId,
      kind: 'upload',
      name: record.name,
      driveId: stampId,
      bytes: content.size,
      phase: UPLOAD_STEP_LOCAL,
      label: 'Updating',
    })
    const onPct = (value: number) => {
      setPct(value)
      useTransfersStore.getState().update(upId, { pct: value })
    }
    const onBeeWait = (wait: 'node' | 'resuming') => {
      setStatus(wait === 'node' ? UPLOAD_PAUSED : UPLOAD_RESUMING)
      useTransfersStore.getState().update(upId, { waiting: wait === 'node' ? 'node' : undefined })
    }
    const retry = {
      pause: async () => waitWhileBeeDown(onBeeWait),
      onRetry: (n: number) => setStatus(`Trying again… (${n})`),
    }

    try {
      // Same safeguards as a first upload: wait out a stopped node, retry a
      // failed copy (Bee still says "ready" for a few seconds after a stop),
      // stop at once on a full drive, and follow the new version to the network.
      const { reference, tagUid } = await withUploadRetries(
        async () => {
          setStatus(UPLOAD_STEP_LOCAL)
          onPct(0)
          let uid: number | undefined

          try {
            uid = (await beeApi.createTag()).uid
          } catch {
            // No tag — the update still works, just without network progress.
          }
          const res =
            record.type === 'file'
              ? await beeApi.uploadFileWithProgress(content.entries[0].file, stampId, onPct, true, uid)
              : await beeApi.uploadCollectionWithProgress(
                  content.entries,
                  stampId,
                  {
                    ...(isSite ? { indexDocument: content.indexDocument, errorDocument: '404.html' } : {}),
                    tagUid: uid,
                  },
                  onPct,
                )

          return { reference: res.reference, tagUid: uid }
        },
        { attempts: 8, delayMs: 10_000, ...retry },
      )

      // Store on the network FIRST, then move the address — as a first
      // publish does: pointing people at a version that is only on this node
      // gives them a half-loaded site. A stall is soft (same as first
      // publish): Bee keeps pushing in the background and the address moves.
      if (tagUid !== undefined) {
        useTransfersStore.getState().remove(upId)
        update(record.id, { pendingTagUid: tagUid })
        setStatus(UPLOAD_STEP_NETWORK)
        setPct(null)
        setStoringTagUid(tagUid)
        const { complete } = await followTagPropagation(tagUid, record.name, stampId)

        setStoringTagUid(null)

        if (!complete) setStatus('Still storing in the background…')
      } else {
        useTransfersStore.getState().finish(upId)
      }

      setStatus('Pointing the permanent address to the new version…')
      setPct(null)
      const topicHex = await topicFromString(record.feedTopic ?? record.name)

      await withUploadRetries(async () => serverApi.createFeedUpdate(topicHex, reference, stampId), {
        attempts: 3,
        delayMs: 5000,
        ...retry,
      })
      update(record.id, { hash: reference, size: content.size, uploadedAt: Date.now() })

      if (closedRef.current) {
        serverApi
          .createNotification({
            type: 'info',
            title: isSite ? 'Site updated' : 'New version published',
            body: `“${record.name}” now shows the new version.`,
            link: `/drive?open=${stampId}`,
          })
          .catch(() => undefined)
      }
      setPhase('done')
    } catch (err) {
      useTransfersStore.getState().finish(upId, 'failed')
      setStoringTagUid(null)
      const raw = err instanceof Error ? err.message : ''
      const match = raw.match(/"message":"([^"]+)"/)
      const message = isDriveFullError(err)
        ? 'This drive is full — extend it, or publish the new version to a new drive.'
        : `Could not publish the update: ${match ? match[1] : friendlyError(err, 'unknown error')}`

      if (closedRef.current) {
        serverApi
          .createNotification({
            type: 'info',
            title: `“${record.name}” wasn’t updated`,
            body: message,
            link: `/drive?open=${stampId}`,
          })
          .catch(() => undefined)
      }
      setError(message)
      setPhase('select')
    }
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50"
      style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
      onClick={() => {
        if (phase !== 'updating') onClose()
      }}
    >
      <div
        className="rounded-xl border p-6 w-96 space-y-5 max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto"
        style={{ backgroundColor: 'rgb(var(--bg-surface))' }}
        onClick={e => e.stopPropagation()}
      >
        <div>
          <div className="flex items-center gap-2 mb-1">
            <Rss size={14} style={{ color: 'rgb(var(--accent))' }} />
            <p className="text-sm font-semibold">{isSite ? 'Update site' : 'Publish a new version'}</p>
          </div>
          <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
            {record.name}
            {record.feedTopic && record.feedTopic !== record.name ? ` · ${record.feedTopic}` : ''}
          </p>
        </div>

        {phase === 'select' && (
          <>
            <div
              onDragOver={e => {
                e.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              onClick={() => (record.type === 'file' ? fileInputRef.current?.click() : dirInputRef.current?.click())}
              className="rounded-lg border-2 border-dashed cursor-pointer transition-colors"
              style={{
                borderColor: content ? 'rgb(var(--accent))' : dragging ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                backgroundColor: dragging ? 'rgba(247,104,8,0.04)' : 'transparent',
              }}
            >
              <div className="py-8 flex flex-col items-center gap-2 text-center px-4">
                {content ? (
                  <>
                    <Check size={18} color="#4ade80" />
                    <p className="text-sm font-medium">{formatBytes(content.size)}</p>
                    <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                      {content.entries.length > 1 ? `${content.entries.length} files` : content.entries[0]?.path}
                    </p>
                  </>
                ) : (
                  <>
                    <Upload size={18} style={{ color: 'rgb(var(--fg-muted))' }} />
                    <p className="text-sm" style={{ color: 'rgb(var(--fg-muted))' }}>
                      Drop new {record.type} here or click to browse
                    </p>
                  </>
                )}
              </div>
            </div>

            <input ref={fileInputRef} type="file" className="hidden" onChange={handleFileInput} />
            <input
              ref={dirInputRef}
              type="file"
              className="hidden"
              // @ts-expect-error — webkitdirectory not in TS types
              webkitdirectory="true"
              onChange={handleDirInput}
            />

            <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
              Uses existing storage. If the drive is expired or full, extend it first.
            </p>

            {error && (
              <p
                className="text-xs px-3 py-2 rounded"
                style={{ backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444' }}
              >
                {error}
              </p>
            )}

            <div className="flex gap-3">
              <button
                onClick={onClose}
                className="flex-1 py-2 rounded-lg text-sm"
                style={{ color: 'rgb(var(--fg-muted))' }}
              >
                Cancel
              </button>
              <button
                onClick={doUpdate}
                disabled={!content}
                className="flex-1 py-2 rounded-lg text-sm font-semibold disabled:opacity-40"
                style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
              >
                Publish update
              </button>
            </div>
          </>
        )}

        {phase === 'updating' && (
          <div className="flex flex-col items-center gap-3 py-6">
            <RefreshCw size={20} className="animate-spin" style={{ color: 'rgb(var(--accent))' }} />
            <p className="text-sm text-center" style={{ color: 'rgb(var(--fg-muted))' }}>
              {storingTransfer?.waiting ? `Step 2 of 2 · ${waitLabel(storingTransfer.waiting)}` : status}
              {pct !== null && !storingTransfer ? ` ${pct}%` : ''}
            </p>
            {storingTransfer && (
              <div className="w-full">
                <PropagationVisual transfer={storingTransfer} subject={subject} />
              </div>
            )}
            {pct !== null && !storingTransfer && (
              <div
                className="w-full h-1.5 rounded-full overflow-hidden"
                style={{ backgroundColor: 'rgb(var(--border))' }}
              >
                <div
                  className="h-full transition-all"
                  style={{ width: `${pct}%`, backgroundColor: 'rgb(var(--accent))' }}
                />
              </div>
            )}
            <p className="text-xs text-center" style={{ color: 'rgb(var(--fg-muted))' }}>
              {isSite ? 'The site' : 'It'} switches to the new version once it’s stored on the network.
            </p>
            <button
              onClick={() => {
                closedRef.current = true
                onClose()
              }}
              className="text-xs underline"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              Keep going in the background
            </button>
          </div>
        )}

        {phase === 'done' && (
          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center shrink-0"
                style={{ backgroundColor: 'rgba(74,222,128,0.15)' }}
              >
                <Check size={14} color="#4ade80" />
              </div>
              <p className="text-sm font-medium">{isSite ? 'Site updated' : 'New version published'}</p>
            </div>
            {record.feedManifestAddress && (
              <div className="rounded-lg border p-3 space-y-2" style={{ backgroundColor: 'rgb(var(--bg))' }}>
                <p className="font-mono text-xs break-all">{record.feedManifestAddress}</p>
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(record.feedManifestAddress!)
                      setCopied(true)
                      setTimeout(() => setCopied(false), 2000)
                    }}
                    className="flex items-center gap-1.5 px-2 py-1 rounded text-xs transition-colors"
                    style={{ color: copied ? '#4ade80' : 'rgb(var(--fg-muted))' }}
                  >
                    {copied ? <Check size={11} /> : <Copy size={11} />}
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                  <a
                    href={swarmContentUrl(record.feedManifestAddress)}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center gap-1.5 px-2 py-1 rounded text-xs"
                    style={{ color: 'rgb(var(--fg-muted))' }}
                  >
                    <ExternalLink size={11} />
                    Open
                  </a>
                </div>
              </div>
            )}
            <button
              onClick={onClose}
              className="w-full py-2 rounded-lg text-sm font-semibold border"
              style={{ backgroundColor: 'transparent', color: 'rgb(var(--fg))' }}
            >
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── RecordRow ────────────────────────────────────────────────────────────────

interface RecordRowProps {
  record: UploadRecord
  // Live expiry from the drive's current stamp TTL. record.expiresAt is a
  // snapshot frozen at upload time — extending the drive (or TTL drift from
  // network price changes) leaves it stale, showing "Expired" on files whose
  // batch is alive. The snapshot is only the fallback when Bee doesn't list
  // the stamp.
  liveExpiresAt?: number
  copiedId: string | null
  /** Last download failure for a record (R3b-1b) — shown inline with a retry, never an alert */
  downloadErrors: Record<string, string>
  gatewayUrl: string
  onCopy: (id: string, hash: string) => void
  onUpdate: (id: string) => void
  onDownload: (id: string, hash: string, name: string) => void
  onRemove: (id: string) => void
  onSetENS?: (id: string) => void
  /** Keep the ENS button's slot on every row when the list holds a website, so the columns line up. */
  reserveEnsSlot?: boolean
  onDragStart?: (e: React.DragEvent, id: string) => void
  onDragEnd?: () => void
}

function RecordRow({
  record,
  liveExpiresAt,
  copiedId,
  downloadErrors,
  gatewayUrl,
  onCopy,
  onUpdate,
  onDownload,
  onRemove,
  onSetENS,
  reserveEnsSlot = false,
  onDragStart,
  onDragEnd,
}: RecordRowProps) {
  const expiresAt = liveExpiresAt ?? record.expiresAt
  const { label: expiry, urgent } = timeUntil(expiresAt)
  const linkHash = record.feedManifestAddress ?? record.hash
  const isEnc = record.isEncrypted && record.actPublisher && record.actHistoryRef
  // Still propagating (#23): the record exists from the moment the local
  // upload lands; while its tag is unfinished the row shows the live network
  // push instead of expiry. Falls back to a static hint when no follower is
  // attached yet (resume runs shortly after app start).
  const propagating = useTransfersStore(state =>
    record.pendingTagUid !== undefined ? state.transfers.find(t => t.id === `tag:${record.pendingTagUid}`) : undefined,
  )
  // A new version of this site/file being published (Update content): shown
  // on this row, not as a second in-progress row.
  const updating = useTransfersStore(state =>
    state.transfers.find(t => t.id === updateTransferId(record.id) && t.status === 'active'),
  )
  const rowTransfer = updating ?? propagating
  // This row's own download (R4-14): several can run at once, so each row
  // reads its own tracker entry instead of one page-wide "active download".
  const downloadPct = useTransfersStore(state => {
    const t = state.transfers.find(x => x.id === `dl:${record.id}` && x.status === 'active')

    return t ? (t.pct ?? 0) : null
  })
  // Time left as a hover hint on the row's status (R4-13) — the column itself
  // stays fixed-width; strings are stable snapshots for the store selector.
  const transferEta = useTransfersStore(state => {
    const t =
      state.transfers.find(x => x.id === `dl:${record.id}` && x.status === 'active') ??
      state.transfers.find(x => x.id === updateTransferId(record.id) && x.status === 'active') ??
      (record.pendingTagUid !== undefined
        ? state.transfers.find(x => x.id === `tag:${record.pendingTagUid}`)
        : undefined)

    return t ? etaText(t) : null
  })

  // For encrypted files, build a proxy URL that includes ACT headers
  const actProxyUrl = isEnc
    ? `/act/download/${record.hash}?publisher=${record.actPublisher}&history=${record.actHistoryRef}`
    : null
  const openUrl = actProxyUrl ?? swarmContentUrl(linkHash)

  return (
    <div
      draggable={Boolean(onDragStart)}
      onDragStart={onDragStart ? e => onDragStart(e, record.id) : undefined}
      onDragEnd={onDragEnd}
      className="px-2 py-2 flex items-center gap-3 transition-colors hover:bg-white/[0.02]"
    >
      {/* Type icon or thumbnail */}
      <div
        className="w-6 h-6 rounded overflow-hidden flex items-center justify-center shrink-0"
        style={{ backgroundColor: 'rgb(var(--bg))' }}
      >
        {record.isEncrypted ? (
          <Lock size={12} style={{ color: 'rgb(var(--accent))' }} />
        ) : record.type === 'file' && isImageFile(record.name) ? (
          <img
            // Not a link: fetched by the page itself, so through the API base.
            src={`${getBeeUrl()}/bzz/${record.hash}/`}
            // Asked like the download (with CORS): a plain image request got an
            // answer without the CORS header, the browser cached it, and the
            // download then reused it and was blocked.
            crossOrigin="anonymous"
            className="w-full h-full object-cover"
            onError={e => {
              ;(e.target as HTMLImageElement).style.display = 'none'
            }}
            alt=""
          />
        ) : record.type === 'website' ? (
          <Globe size={12} style={{ color: 'rgb(var(--fg-muted))' }} />
        ) : record.type === 'folder' ? (
          <FolderOpen size={12} style={{ color: 'rgb(var(--fg-muted))' }} />
        ) : (
          <File size={12} style={{ color: 'rgb(var(--fg-muted))' }} />
        )}
      </div>

      {/* Name + feed badge */}
      <div className="flex items-center gap-2 flex-1 min-w-0">
        {(record.type === 'folder' || record.type === 'website') && !isEnc ? (
          <a
            href={swarmContentUrl(linkHash)}
            target="_blank"
            rel="noreferrer"
            className="text-xs font-medium truncate hover:underline"
            style={{ color: 'rgb(var(--fg))' }}
          >
            {record.name}
          </a>
        ) : (
          <p className="text-xs font-medium truncate">{record.name}</p>
        )}
        {record.hasFeed && (
          <button
            onClick={() => onUpdate(record.id)}
            className="shrink-0 flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-medium transition-opacity hover:opacity-80"
            style={{ backgroundColor: 'rgba(247,104,8,0.12)', color: 'rgb(var(--accent))' }}
          >
            <RefreshCw size={9} />
            Update content
          </button>
        )}
        {record.ensDomain && (
          <a
            href={`https://${record.ensDomain}.limo`}
            target="_blank"
            rel="noreferrer"
            title={`${record.ensDomain}.limo`}
            className="shrink-0 flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-medium transition-opacity hover:opacity-80"
            style={{ backgroundColor: 'rgba(74,222,128,0.12)', color: '#4ade80' }}
          >
            {record.ensDomain}
            <ExternalLink size={8} />
          </a>
        )}
      </div>

      {/* Size */}
      <span
        className="text-xs shrink-0 hidden sm:block w-[4.5rem] text-right whitespace-nowrap tabular-nums"
        style={{ color: 'rgb(var(--fg-muted))' }}
      >
        {formatBytes(record.size)}
      </span>

      {/* Expiry — while a download runs, this status area is taken over by
          prominent download progress: a % squeezed between action icons was
          nearly invisible (finding #7). */}
      {downloadPct !== null ? (
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-24 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'rgb(var(--border))' }}>
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${Math.max(downloadPct, 2)}%`, backgroundColor: 'rgb(var(--accent))' }}
            />
          </div>
          <span
            title={transferEta ?? undefined}
            className="text-[10px] uppercase tracking-widest font-semibold w-24 text-right whitespace-nowrap tabular-nums"
            style={{ color: 'rgb(var(--accent))' }}
          >
            {savingLabel(downloadPct)}
          </span>
        </div>
      ) : downloadErrors[record.id] ? (
        // Failed download (R3b-1b): inline, in the same status column, with a
        // retry — the reason is on hover so the row keeps its layout.
        <div className="flex items-center justify-end gap-2 shrink-0 w-[12.5rem]" title={downloadErrors[record.id]}>
          <span
            className="text-[10px] uppercase tracking-widest font-semibold whitespace-nowrap"
            style={{ color: '#ef4444' }}
          >
            Download failed
          </span>
          <button
            onClick={() => onDownload(record.id, record.hash, record.name)}
            className="text-[10px] uppercase tracking-widest font-semibold underline whitespace-nowrap"
            style={{ color: 'rgb(var(--fg))' }}
          >
            Retry
          </button>
        </div>
      ) : updating || record.pendingTagUid !== undefined ? (
        // Still spreading to the network (#23) — same prominent treatment as
        // downloads, driven by the tracker entry this record's tag feeds.
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-24 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'rgb(var(--border))' }}>
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${Math.max(rowTransfer?.pct ?? 0, 2)}%`,
                backgroundColor: rowTransfer?.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))',
              }}
            />
          </div>
          <span
            title={waitLabel(rowTransfer?.waiting) ?? transferEta ?? undefined}
            className="text-[10px] uppercase tracking-widest font-semibold w-24 text-right whitespace-nowrap tabular-nums"
            style={{ color: rowTransfer?.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))' }}
          >
            {rowStatusLabel(rowTransfer?.waiting, rowTransfer?.pct ?? null, updating ? 'Updating' : 'Storing')}
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-2 shrink-0">
          <ExpiryBar expiresAt={expiresAt} />
          <span
            className="text-[10px] uppercase tracking-widest font-semibold w-24 text-right whitespace-nowrap"
            style={{ color: urgent ? '#ef4444' : 'rgb(var(--fg-muted))' }}
          >
            {expiry}
          </span>
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center gap-0.5 shrink-0">
        {record.type === 'website' && onSetENS ? (
          <button
            onClick={() => onSetENS(record.id)}
            title={record.ensDomain ? `Update ENS (${record.ensDomain})` : 'Set ENS domain'}
            className="flex items-center justify-center gap-1 w-16 py-0.5 rounded text-[10px] font-medium transition-colors mr-1"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <Globe size={11} />
            {record.ensDomain ? 'ENS' : 'Set ENS'}
          </button>
        ) : (
          reserveEnsSlot && <span className="w-16 mr-1 shrink-0" aria-hidden="true" />
        )}
        {!isEnc && (
          <button
            onClick={() => onCopy(record.id, linkHash)}
            title="Copy link"
            className="w-6 h-6 flex items-center justify-center rounded transition-colors"
            style={{ color: copiedId === record.id ? '#4ade80' : 'rgb(var(--fg-muted))' }}
          >
            <Copy size={12} />
          </button>
        )}
        {!isEnc && (
          <a
            href={swarmContentUrl(linkHash)}
            target="_blank"
            rel="noreferrer"
            title="Open"
            className="w-6 h-6 flex items-center justify-center rounded"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <ExternalLink size={12} />
          </a>
        )}
        {downloadPct !== null ? (
          // Progress lives in the row's status area now; keep the icon slot
          // as a spinner so the layout doesn't jump (#136).
          <span title="Downloading…" className="w-6 h-6 flex items-center justify-center shrink-0">
            <RefreshCw size={12} className="animate-spin" style={{ color: 'rgb(var(--accent))' }} />
          </span>
        ) : (
          <button
            onClick={() => onDownload(record.id, record.hash, record.name)}
            title="Download"
            className="w-6 h-6 flex items-center justify-center rounded transition-colors"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <Download size={12} />
          </button>
        )}
        {/* Forget, not delete: classic drives can't remove content from Swarm —
            this only drops the local record. Reclaimable rows keep the trash
            icon because there deletion is real. */}
        <button
          onClick={() => onRemove(record.id)}
          title="Forget — file stays on Swarm until the drive expires"
          className="w-6 h-6 flex items-center justify-center rounded transition-colors hover:text-[rgb(var(--fg))]"
          style={{ color: 'rgb(var(--fg-muted))' }}
        >
          <X size={12} />
        </button>
      </div>
    </div>
  )
}

// ─── DriveCard ─────────────────────────────────────────────────────────────────

interface DriveCardProps {
  stamp: Stamp
  records: UploadRecord[]
  folders: DriveFolder[]
  gatewayUrl: string
  copiedId: string | null
  customName?: string
  /** Auto-extend enabled for this drive (#129) — shows the card badge. */
  autoExtendOn?: boolean
  /** Configured duration in months — for the badge tooltip. */
  autoExtendMonths?: number
  /** In the advance-notice window (#138) — badge turns amber. */
  autoExtendUpcoming?: boolean
  /** Last automatic extension failed (#138) — badge turns red. */
  autoExtendFailed?: boolean
  /** Why it failed — shown in the badge tooltip, self-contained. */
  autoExtendFailedReason?: string
  /** Open the auto-extend dialog (#129). */
  onAutoExtend?: () => void
  encrypted?: boolean
  granteeCount?: number
  /** Latest public metadata-wrapper ref — the health-check target (#93). */
  wrapperRef?: string
  onOpen: (folderId?: string) => void
  onExtend: () => void
  onShare?: () => void
  onRename: (name: string) => void
  onCopy: (id: string, hash: string) => void
  onUpdate: (id: string) => void
  onDownload: (id: string, hash: string, name: string) => void
  onRemove: (id: string) => void
  onSetENS: (id: string) => void
  onMoveToFolder: (recordId: string, folderId: string) => void
}

function DriveCard({
  stamp,
  records,
  folders,
  gatewayUrl,
  copiedId,
  customName,
  onOpen,
  onExtend,
  onRename,
  onCopy,
  onUpdate,
  onDownload,
  onRemove,
  onSetENS,
  encrypted,
  granteeCount,
  wrapperRef,
  onShare,
  onMoveToFolder,
  autoExtendOn,
  autoExtendMonths,
  autoExtendUpcoming,
  autoExtendFailed,
  autoExtendFailedReason,
  onAutoExtend,
}: DriveCardProps) {
  const [inlineDraggingId, setInlineDraggingId] = useState<string | null>(null)
  const [inlineDragOverFolderId, setInlineDragOverFolderId] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameInput, setRenameInput] = useState('')
  const [kebabOpen, setKebabOpen] = useState(false)
  const kebabRef = useRef<HTMLDivElement>(null)
  // A size change still on its way: Bee shows the old size for a minute or
  // two after the Extend window closes. Check more often until it arrives.
  const growing = growingTo(
    useDriveResize(state => state.growing[stamp.batchID.toLowerCase()]),
    stamp.depth,
  )
  const addingTime = useAddingTime(stamp.batchID, stamp.batchTTL)
  const cardQueryClient = useQueryClient()

  useEffect(() => {
    if (growing === null) return
    const timer = setInterval(async () => cardQueryClient.invalidateQueries({ queryKey: ['bee', 'stamps'] }), 10_000)

    return () => clearInterval(timer)
  }, [growing, cardQueryClient])
  const MAX_TTL = 365 * 24 * 3600
  const ttlPct = Math.min((stamp.batchTTL / MAX_TTL) * 100, 100)
  const color = ttlColor(stamp.batchTTL)
  const hasName = Boolean(customName || stamp.label)
  const driveName = customName || stamp.label || `${stamp.batchID.slice(0, 8)}…`
  // Used = what the drive really stores (Bee's bucket counts); see lib/drive-space.
  const { data: driveUsage } = useDriveUsage()
  const space = driveSpace(
    depthToBytes(stamp.depth),
    stampFillRatio(stamp),
    records.reduce((sum, r) => sum + (r.size || 0), 0),
    driveUsage?.[stamp.batchID.toLowerCase()],
  )
  const isFull = space.state === 'full'
  const spaceColor = isFull ? '#ef4444' : space.state === 'almost-full' ? '#f59e0b' : 'rgb(var(--fg-muted))'
  // #93: slow-cadence health check for SHARED drives. Target = the PUBLIC
  // metadata wrapper (the first hop recipients resolve) — ACT file refs are
  // encrypted pointers that stewardship cannot verify, so drives without a
  // recorded wrapper ref are simply not checked.
  const isShared = Boolean(encrypted && granteeCount && granteeCount > 1)
  const { data: healthOk } = useQuery({
    queryKey: ['drive-health', stamp.batchID, wrapperRef],
    // Two-strike rule: bee's IsRetrievable retrieves ONLY from the network
    // (steward netGetter — bypasses the local store), which is the right
    // question but flaky for freshly-pushed content on a light node. Only
    // report unhealthy when two checks ~25s apart BOTH fail.
    queryFn: async () => {
      if (await beeApi.checkRetrievable(wrapperRef!)) return true
      await new Promise(r => setTimeout(r, 25_000))

      return beeApi.checkRetrievable(wrapperRef!)
    },
    enabled: isShared && Boolean(wrapperRef) && stamp.usable,
    // Red verdicts re-check every 10 minutes so the pill clears itself once
    // the network catches up; healthy drives only re-check hourly.
    refetchInterval: query => (query.state.data === false ? 10 * 60 * 1000 : 60 * 60 * 1000),
    staleTime: 10 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const showHealthWarning = isShared && healthOk === false
  const [fixingAvailability, setFixingAvailability] = useState(false)
  const healthQueryClient = useQueryClient()

  /** #93 fix action: re-push the shared metadata from this node, then re-check. */
  async function fixAvailability() {
    if (!wrapperRef || fixingAvailability) return
    setFixingAvailability(true)

    try {
      await beeApi.reuploadToNetwork(wrapperRef, stamp.batchID)
    } catch {
      // Soft failure — the re-check below reports the true state either way.
    }
    await healthQueryClient.invalidateQueries({ queryKey: ['drive-health', stamp.batchID, wrapperRef] })
    setFixingAvailability(false)
  }
  const ttlDays = stamp.batchTTL / 86400
  // Critical = days-pill turns red. Matches Figma's 'red at ≤7 days' threshold.
  const isCriticalTtl = stamp.usable && ttlDays > 0 && ttlDays <= 7
  // Extend button surfaces earlier so users have time to act before things go red.
  const needsExtend = stamp.usable && ((ttlDays > 0 && ttlDays <= 30) || isFull)
  const hasWebsite = records.some(r => r.type === 'website')

  // Close kebab on outside click
  useEffect(() => {
    if (!kebabOpen) return
    const handler = (e: MouseEvent) => {
      if (kebabRef.current && !kebabRef.current.contains(e.target as Node)) setKebabOpen(false)
    }
    document.addEventListener('mousedown', handler)

    return () => document.removeEventListener('mousedown', handler)
  }, [kebabOpen])
  const rootFolders = folders.filter(f => !f.parentFolderId)
  const rootFiles = records.filter(r => !r.folderId)
  const itemSummary = (() => {
    const parts = []

    if (rootFolders.length > 0) parts.push(`${rootFolders.length} folder${rootFolders.length !== 1 ? 's' : ''}`)

    if (rootFiles.length > 0) parts.push(`${rootFiles.length} file${rootFiles.length !== 1 ? 's' : ''}`)

    // What your files add up to (R7-6) — next to how full the drive is.
    const filesBytes = records.reduce((sum, r) => sum + (r.size ?? 0), 0)

    return (parts.join(', ') || '0 files') + (filesBytes > 0 ? ` · ${formatBytes(filesBytes)}` : '')
  })()

  function renderInlineFolder(folder: DriveFolder, depth: number): React.ReactElement {
    return (
      <div key={folder.id} style={{ paddingLeft: `${depth * 12}px` }}>
        <div
          onClick={() => onOpen(folder.id)}
          onDragOver={e => {
            e.preventDefault()
            setInlineDragOverFolderId(folder.id)
          }}
          onDragLeave={e => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setInlineDragOverFolderId(null)
          }}
          onDrop={e => {
            e.preventDefault()
            const recordId = e.dataTransfer.getData('recordId')

            // Only move if the record belongs to this drive (prevent cross-drive drops)
            if (recordId && records.find(r => r.id === recordId)) {
              onMoveToFolder(recordId, folder.id)
            }
            setInlineDragOverFolderId(null)
            setInlineDraggingId(null)
          }}
          className="flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer select-none transition-colors hover:bg-white/[0.04]"
          style={{
            backgroundColor: inlineDragOverFolderId === folder.id ? 'rgba(247,104,8,0.08)' : undefined,
            outline: inlineDragOverFolderId === folder.id ? '2px solid rgb(var(--accent))' : 'none',
            outlineOffset: '-2px',
          }}
        >
          <FolderOpen size={11} style={{ color: 'rgb(var(--fg-muted))' }} />
          <span className="text-xs flex-1 truncate">{folder.name}</span>
        </div>
      </div>
    )
  }

  return (
    <div className="border-b" style={{ borderColor: 'rgb(var(--border))' }}>
      <div
        className="px-4 py-3 hover:bg-[rgb(var(--bg-surface))] transition-colors cursor-pointer"
        onClick={() => onOpen()}
      >
        {/* Top line: name + pills + actions */}
        <div className="flex items-center gap-2">
          {renaming ? (
            <input
              autoFocus
              value={renameInput}
              onChange={e => setRenameInput(e.target.value)}
              onBlur={() => {
                const val = renameInput.trim()

                if (val) {
                  onRename(val)
                  setRenaming(false)
                } else if (hasName) setRenaming(false)
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  const val = renameInput.trim()

                  if (val) {
                    onRename(val)
                    setRenaming(false)
                  }
                }

                if (e.key === 'Escape' && hasName) setRenaming(false)
              }}
              onClick={e => e.stopPropagation()}
              placeholder="Name this drive…"
              className="text-lg font-medium bg-transparent border-b outline-none flex-1 min-w-0"
              style={{ borderColor: 'rgb(var(--accent))', color: 'rgb(var(--fg))' }}
            />
          ) : !hasName ? (
            <button
              onClick={e => {
                e.stopPropagation()
                setRenameInput('')
                setRenaming(true)
              }}
              className="text-lg font-medium text-left min-w-0 truncate"
              style={{ color: 'rgb(var(--fg-muted))', fontStyle: 'italic' }}
            >
              Name this drive…
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 min-w-0 group/drivename">
              <span className="text-lg font-medium truncate min-w-0">{driveName}</span>
              {/* Same inline-rename affordance as folders and contacts — the
                  kebab's Rename item stays as the all-actions fallback. */}
              <button
                onClick={e => {
                  e.stopPropagation()
                  setRenameInput(driveName)
                  setRenaming(true)
                }}
                className="opacity-0 group-hover/drivename:opacity-100 transition-opacity shrink-0"
                style={{ color: 'rgb(var(--fg-muted))' }}
                aria-label={`Rename ${driveName}`}
              >
                <Pencil size={13} />
              </button>
            </span>
          )}

          {/* Encrypted pill */}
          {encrypted && (
            <span
              className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium shrink-0"
              style={{ backgroundColor: 'rgba(96,165,250,0.12)', color: '#60a5fa' }}
            >
              <Lock size={12} />
              Encrypted{granteeCount && granteeCount > 1 ? ` · ${granteeCount - 1} shared` : ''}
            </span>
          )}

          {/* #93: shared metadata isn't retrievable from the network — the pill
              carries its own cure: one click re-pushes it from this node. */}
          {showHealthWarning && (
            <button
              onClick={e => {
                e.stopPropagation()
                void fixAvailability()
              }}
              disabled={fixingAvailability}
              className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-semibold shrink-0 transition-opacity hover:opacity-80 disabled:opacity-60"
              style={{ backgroundColor: 'rgba(239,68,68,0.12)', color: '#ef4444' }}
              title="Recipients may not be able to open this drive right now — its shared metadata isn't reachable on the network. Click to push it back out from this device."
            >
              <AlertTriangle size={11} />
              {fixingAvailability ? 'Pushing…' : 'Availability · Fix'}
            </button>
          )}

          {/* Confirming pill */}
          {!stamp.usable && (
            <span
              className="text-[10px] px-2 py-0.5 rounded-full font-semibold uppercase tracking-widest animate-pulse shrink-0"
              style={{ backgroundColor: 'rgba(247,104,8,0.1)', color: 'rgb(var(--accent))' }}
            >
              Confirming…
            </span>
          )}

          {/* Website pill — neutral (#22c): it's a content type, not a state;
              green stays reserved for active policies (auto-renew). */}
          {hasWebsite && (
            <span
              className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium shrink-0"
              style={{ backgroundColor: 'rgba(150,150,150,0.12)', color: 'rgb(var(--fg-muted))' }}
            >
              <Globe size={11} />
              Website
            </span>
          )}

          {/* Auto-extend badge (#129) — an active spending policy is card-level
              state; click-through manages or cancels it */}
          {autoExtendOn && (
            <button
              onClick={e => {
                e.stopPropagation()
                onAutoExtend?.()
              }}
              className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium shrink-0 transition-colors hover:bg-white/10"
              style={
                autoExtendFailed
                  ? { backgroundColor: 'rgba(239,68,68,0.12)', color: '#ef4444' }
                  : autoExtendUpcoming
                    ? { backgroundColor: 'rgba(245,158,11,0.12)', color: '#f59e0b' }
                    : { backgroundColor: 'rgba(74,222,128,0.1)', color: '#4ade80' }
              }
              title={
                autoExtendFailed
                  ? `Couldn't extend automatically${autoExtendFailedReason ? `: ${autoExtendFailedReason}` : ''} — click to change it, or add xBZZ`
                  : autoExtendUpcoming
                    ? 'Automatic extension coming up in the next days — click for details or to turn it off'
                    : `Extends automatically${autoExtendMonths ? ` by ${autoExtendMonths} month${autoExtendMonths === 1 ? '' : 's'}` : ''} when under 10 days remain — click to change or turn off`
              }
            >
              <RefreshCw size={11} />
              auto-extend
            </button>
          )}

          {/* Right-side actions. The conditional "Extend storage" button is
              gone (#22b) — a button teleporting in near expiry made rows feel
              unstable; the urgent TTL pill is clickable instead, and the
              kebab always carries "Extend drive…". */}
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <div ref={kebabRef} className="relative">
              <button
                onClick={e => {
                  e.stopPropagation()
                  setKebabOpen(v => !v)
                }}
                aria-label="Drive actions"
                className="w-7 h-7 flex items-center justify-center rounded hover:bg-white/10 transition-colors"
                style={{ color: 'rgb(var(--fg-muted))' }}
              >
                <MoreVertical size={16} />
              </button>
              {kebabOpen && (
                <div
                  className="absolute right-0 top-full mt-1 rounded-lg border py-1 z-40 w-44"
                  style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--border))' }}
                  onClick={e => e.stopPropagation()}
                >
                  <button
                    onClick={() => {
                      setKebabOpen(false)
                      onExtend()
                    }}
                    disabled={!stamp.usable}
                    className="flex items-center gap-2 w-full px-3 py-2 text-xs transition-colors hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{ color: 'rgb(var(--fg))' }}
                  >
                    <Clock size={13} style={{ color: 'rgb(var(--fg-muted))' }} />
                    Extend drive…
                  </button>
                  {onAutoExtend && (
                    <button
                      onClick={() => {
                        setKebabOpen(false)
                        onAutoExtend()
                      }}
                      disabled={!stamp.usable}
                      className="flex items-center gap-2 w-full px-3 py-2 text-xs transition-colors hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed"
                      style={{ color: 'rgb(var(--fg))' }}
                    >
                      <RefreshCw size={13} style={{ color: 'rgb(var(--fg-muted))' }} />
                      Auto-extend…
                    </button>
                  )}
                  {encrypted && onShare && (
                    <button
                      onClick={() => {
                        setKebabOpen(false)
                        onShare()
                      }}
                      className="flex items-center gap-2 w-full px-3 py-2 text-xs transition-colors hover:bg-white/5"
                      style={{ color: 'rgb(var(--fg))' }}
                    >
                      <Share2 size={13} style={{ color: 'rgb(var(--fg-muted))' }} />
                      Share…
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setKebabOpen(false)
                      setRenameInput(hasName ? driveName : '')
                      setRenaming(true)
                    }}
                    className="flex items-center gap-2 w-full px-3 py-2 text-xs transition-colors hover:bg-white/5"
                    style={{ color: 'rgb(var(--fg))' }}
                  >
                    <Pencil size={13} style={{ color: 'rgb(var(--fg-muted))' }} />
                    Rename
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Bottom line: utilization bar + size + days-left pill + items */}
        <div className="flex items-center gap-2 mt-2 text-sm">
          <div
            className="w-32 h-1 rounded-full shrink-0"
            style={{ backgroundColor: 'rgb(var(--border))' }}
            aria-label={`${Math.round(space.usedRatio * 100)}% used`}
            title={USAGE_TOOLTIP}
          >
            <div
              className="h-1 rounded-full"
              style={{
                width: `${space.usedRatio * 100}%`,
                backgroundColor: isFull ? '#ef4444' : space.state === 'almost-full' ? '#f59e0b' : 'rgb(var(--fg))',
              }}
            />
          </div>
          <span
            style={{ color: spaceColor }}
            title={growing !== null ? 'The network confirms the new size in a minute or two.' : USAGE_TOOLTIP}
          >
            {growing !== null
              ? `Extending to ${driveSizeLabel(growing)}…`
              : isFull
                ? `${driveSizeLabel(stamp.depth)} · Full`
                : space.usedBytes > 0
                  ? `${formatBytes(space.usedBytes)} of ${driveSizeLabel(stamp.depth)}${space.state === 'almost-full' ? ' · almost full' : ''}`
                  : driveSizeLabel(stamp.depth)}
          </span>
          {stamp.usable && (
            // The TTL pill is the extend affordance (#22b): where urgency
            // shows is where the action lives. Replaces the conditional
            // "Extend storage" button that popped in near expiry.
            <button
              onClick={e => {
                e.stopPropagation()
                onExtend()
              }}
              title={addingTime ? 'Paid. The new time shows here in a moment.' : 'Extend drive — add space or time'}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full transition-colors hover:ring-1"
              style={
                isCriticalTtl && !addingTime
                  ? { backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444' }
                  : { backgroundColor: 'rgba(255,255,255,0.05)', color: 'rgb(var(--fg-muted))' }
              }
            >
              <Clock size={11} />
              <span className={needsExtend && !addingTime ? 'underline underline-offset-2' : undefined}>
                {addingTime ? 'Extending…' : ttlToDays(stamp.batchTTL)}
              </span>
            </button>
          )}
          <span style={{ color: 'rgb(var(--border))' }}>|</span>
          <span style={{ color: 'rgb(var(--fg-muted))' }}>{itemSummary}</span>
        </div>
      </div>
    </div>
  )
}

// ─── Inline upload panel ───────────────────────────────────────────────────────

type UploadType = 'file' | 'folder'

/**
 * An upload that has no record yet (R5-2) — encrypted uploads, and classic
 * uploads still copying to the local node. Mirrors RecordRow's "Storing"
 * treatment so every upload looks the same whatever the drive type.
 */
/**
 * Pieces an encrypted upload of `bytes` makes: 4 KB data pieces plus the
 * tree above them (encrypted references are 64 bytes → 64 per level) and a
 * few for the manifest. An estimate — shown with "~".
 */
function estimateEncryptedPieces(bytes: number): number {
  const data = Math.max(1, Math.ceil(bytes / 4096))

  return data + Math.ceil(data / 63) + 4
}

function PendingUploadRow({
  transfer,
  encrypted,
  reserveEnsSlot = false,
}: {
  transfer: TransferEntry
  encrypted: boolean
  reserveEnsSlot?: boolean
}) {
  const failed = transfer.status === 'failed'
  const verb = transfer.label ?? 'Storing'

  return (
    <div className="px-2 py-2 flex items-center gap-3" title={transfer.phase || undefined}>
      <div
        className="w-6 h-6 rounded overflow-hidden flex items-center justify-center shrink-0"
        style={{ backgroundColor: 'rgb(var(--bg))' }}
      >
        {verb === 'Encrypting' ? (
          <Lock size={12} style={{ color: 'rgb(var(--accent))' }} />
        ) : (
          <File size={12} style={{ color: 'rgb(var(--fg-muted))' }} />
        )}
      </div>
      <span className="flex-1 min-w-0 text-xs font-medium truncate">{transfer.name}</span>
      <span
        className="text-xs shrink-0 hidden sm:block w-[4.5rem] text-right whitespace-nowrap tabular-nums"
        style={{ color: 'rgb(var(--fg-muted))' }}
      >
        {transfer.bytes !== undefined ? formatBytes(transfer.bytes) : ''}
      </span>
      <div className="flex items-center gap-2 shrink-0">
        <div className="w-24 h-1 rounded-full overflow-hidden" style={{ backgroundColor: 'rgb(var(--border))' }}>
          <div
            className="h-full rounded-full transition-all"
            style={{
              width: `${Math.max(transfer.pct ?? 0, 2)}%`,
              backgroundColor: failed ? '#ef4444' : transfer.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))',
            }}
          />
        </div>
        <span
          className="text-[10px] uppercase tracking-widest font-semibold w-24 text-right whitespace-nowrap tabular-nums"
          style={{ color: failed ? '#ef4444' : transfer.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))' }}
        >
          {failed ? 'Failed' : rowStatusLabel(transfer.waiting, transfer.pct, verb)}
        </span>
      </div>
      {/* Same width as RecordRow's action group (R6-2): buttons are 24px, 2px
          apart — encrypted rows have download + ✕ (50px), classic rows also
          copy + open (102px); the ENS slot adds 64px + 4px margin + 2px gap
          when the list holds a site. */}
      <div
        className="shrink-0"
        style={{ width: (encrypted ? 50 : 102) + (reserveEnsSlot ? 70 : 0) }}
        aria-hidden="true"
      />
    </div>
  )
}

/**
 * The upload panel, re-attached (consistency with deletable drives): coming
 * back to a drive while one of its uploads runs shows the same panel the
 * upload form showed — same step titles, same visual — driven by the global
 * tracker entry, so leaving the drive never loses the view of it.
 */
function ResumedUploadPanel({ transfer }: { transfer: TransferEntry }) {
  const networkStep = transfer.id.startsWith('tag:')
  const encrypting = transfer.label === 'Encrypting'
  const showVisual = networkStep || encrypting
  const title = transfer.waiting
    ? `${networkStep ? 'Step 2 of 2 · ' : ''}${waitLabel(transfer.waiting)}`
    : networkStep
      ? UPLOAD_STEP_NETWORK
      : encrypting
        ? UPLOAD_ENCRYPTED
        : UPLOAD_STEP_LOCAL

  return (
    <div
      className="max-w-xl rounded-xl border p-6 mb-4 space-y-3"
      style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--border))' }}
    >
      <div className="flex items-center gap-2">
        <RefreshCw
          size={13}
          className={`shrink-0 ${transfer.waiting === 'node' ? '' : 'animate-spin'}`}
          style={{ color: transfer.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))' }}
        />
        <p className="text-sm tabular-nums truncate" style={{ color: 'rgb(var(--fg-muted))' }}>
          {title}
          {!showVisual && !transfer.waiting && transfer.pct !== null && transfer.pct > 0 && ` — ${transfer.pct}%`}
        </p>
      </div>
      <p className="text-xs font-medium truncate" style={{ color: 'rgb(var(--fg))' }}>
        {transfer.name}
      </p>
      {showVisual ? (
        <PropagationVisual transfer={transfer} approxTotal={!networkStep} />
      ) : (
        <div className="h-1 rounded-full" style={{ backgroundColor: 'rgb(var(--border))' }}>
          <div
            className="h-1 rounded-full transition-all"
            style={{
              width: `${Math.max(transfer.pct ?? 0, 2)}%`,
              backgroundColor: transfer.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))',
            }}
          />
        </div>
      )}
    </div>
  )
}

interface AddFileProps {
  driveId: string
  encrypted?: boolean
  actHistoryRef?: string
  onDone: () => void
  onAdd: (record: UploadRecord) => void
  /** Latest public wrapper ref after the metadata feed update (#93 health checks). */
  onWrapperRef?: (ref: string) => void
  /** Folder the upload lands in — so its in-progress row shows there (R5-2). */
  folderId?: string
  /** What's left on the drive — an upload that doesn't fit is refused before anything is spent. */
  space?: DriveSpace
}

/** Text safe inside HTML (file and folder names can contain < > & " '). */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function generateFolderIndex(name: string, entries: FileEntry[]): FileEntry {
  // Names are escaped for display; links are percent-encoded per path segment
  // so spaces, # and ? in file names still resolve.
  const rows = entries
    .map(e => {
      const href = e.path.split('/').map(encodeURIComponent).join('/')

      return `<li><a href="${escapeHtml(href)}">${escapeHtml(e.path)}</a></li>`
    })
    .join('\n')
  const title = escapeHtml(name)
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:800px;margin:40px auto;padding:0 20px}h1{font-weight:500;margin-bottom:20px}ul{list-style:none;padding:0}li{padding:6px 0;border-bottom:1px solid #eee}a{text-decoration:none;color:#0066cc}a:hover{text-decoration:underline}</style>
</head><body><h1>${title}</h1><ul>
${rows}
</ul></body></html>`
  // Use globalThis.File to avoid conflict with the lucide-react File icon import
  const FileClass = globalThis.File

  return { path: '_index.html', file: new FileClass([html], '_index.html', { type: 'text/html' }) }
}

function AddFilePanel({
  driveId,
  encrypted,
  actHistoryRef,
  onDone,
  onAdd,
  onWrapperRef,
  folderId,
  space,
}: AddFileProps) {
  const { data: addresses } = useAddresses()
  const [phase, setPhase] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [dragging, setDragging] = useState(false)
  // Stage-2 propagation is tracked in the global transfers store (#4/#5) —
  // this only remembers WHICH entry belongs to this panel's current upload.
  const [propagationTagUid, setPropagationTagUid] = useState<number | null>(null)
  const propagationTransfer = useTransfersStore(state =>
    propagationTagUid === null ? undefined : state.transfers.find(t => t.id === `tag:${propagationTagUid}`),
  )
  // Encrypted uploads are one direct step (no tag): their entry carries
  // pieces estimated from the bytes Bee has accepted — it only takes more as
  // it pushes — so they get the same visual as a regular upload (R7-2).
  const [encryptedUpId, setEncryptedUpId] = useState<string | null>(null)
  const encryptedTransfer = useTransfersStore(state =>
    encryptedUpId === null ? undefined : state.transfers.find(t => t.id === encryptedUpId),
  )

  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)

  async function handleUpload(entries: FileEntry[], name: string, type: UploadType) {
    setError(null)
    setProgress(null)

    // Refuse what can't fit before anything is spent or copied.
    const uploadBytes = entries.reduce((sum, e) => sum + e.file.size, 0)

    if (space && !fitsInDrive(space, uploadBytes)) {
      setError(
        space.state === 'full'
          ? 'This drive is full — extend it to add more.'
          : `This is ${formatBytes(uploadBytes)}, and this drive has about ${formatBytes(space.leftBytes)} left — extend the drive or pick another.`,
      )

      return
    }

    setUploading(true)

    // R5-2: every upload is a global transfer from its first byte — the
    // sidebar indicator and an in-progress row in the drive show it from any
    // page, exactly like the network step of classic uploads. Encrypted
    // uploads are one step; classic uploads hand over to the tag entry
    // (Step 2) once the local copy lands.
    const transfers = useTransfersStore.getState()
    const upId = `up:${crypto.randomUUID()}`

    transfers.begin({
      id: upId,
      kind: 'upload',
      name,
      driveId,
      folderId,
      bytes: entries.reduce((sum, e) => sum + e.file.size, 0),
      phase: encrypted ? UPLOAD_ENCRYPTED : UPLOAD_STEP_LOCAL,
      label: encrypted ? 'Encrypting' : 'Copying',
    })
    const totalBytes = entries.reduce((sum, e) => sum + e.file.size, 0)
    const estPieces = estimateEncryptedPieces(totalBytes) + (type === 'folder' ? entries.length : 0)

    setEncryptedUpId(encrypted ? upId : null)
    const onUploadPct = (pct: number) => {
      setProgress(pct)

      if (encrypted) {
        useTransfersStore.getState().chunkProgress(upId, Math.round((pct / 100) * estPieces), estPieces)
      } else {
        useTransfersStore.getState().update(upId, { pct })
      }
    }

    // For folder uploads inject a generated directory listing so /bzz/{hash}/ resolves
    const uploadEntries = type === 'folder' ? [...entries, generateFolderIndex(name, entries)] : entries
    const indexDocument = type === 'folder' ? '_index.html' : undefined

    // Bee stopped before the network step (R8-3): the panel and the sidebar
    // card say "Paused", and the outage doesn't use up waits or attempts.
    const onBeeWait = (wait: 'node' | 'resuming') => {
      setPhase(wait === 'node' ? UPLOAD_PAUSED : UPLOAD_RESUMING)
      useTransfersStore.getState().update(upId, { waiting: wait === 'node' ? 'node' : undefined })
    }

    try {
      await pollStampUsable(driveId, setPhase, onBeeWait)

      // The drive's ACT history as the app keeps it — an upload doesn't change
      // it (only grants do), so it is never written back from here. Fetched
      // inside the retried step: a first one is made with a small upload, which
      // can meet the same just-usable-drive hiccups as the upload itself.
      let currentHistoryRef: string | undefined

      async function doUpload(): Promise<{ reference: string; historyAddress?: string; tagUid?: number }> {
        setPhase(encrypted ? UPLOAD_ENCRYPTED : UPLOAD_STEP_LOCAL)
        setProgress(0)

        if (encrypted) {
          currentHistoryRef ??= (await serverApi.getDriveHead(driveId, actHistoryRef)).historyRef

          if (type === 'file') {
            return beeApi.uploadFileWithACT(entries[0].file, driveId, currentHistoryRef, onUploadPct)
          }

          return beeApi.uploadCollectionWithACT(
            uploadEntries,
            driveId,
            currentHistoryRef,
            { indexDocument },
            onUploadPct,
          )
        }

        // Regular (deferred) upload — a tag (#92) tracks network propagation
        // after the XHR bar (which only measures bytes to the LOCAL node).
        let tagUid: number | undefined

        try {
          tagUid = (await beeApi.createTag()).uid
        } catch {
          // Tags unavailable — proceed without stage-2 progress.
        }

        if (type === 'file') {
          const res = await beeApi.uploadFileWithProgress(entries[0].file, driveId, onUploadPct, true, tagUid)

          return { reference: res.reference, tagUid }
        }

        const res = await beeApi.uploadCollectionWithProgress(
          uploadEntries,
          driveId,
          { indexDocument, tagUid },
          onUploadPct,
        )

        return { reference: res.reference, tagUid }
      }

      // Outages don't use up attempts — at most 3 times, so a Bee that keeps
      // going down mid-copy can't retry forever (R8-3 follow-up).
      const result = await withUploadRetries(doUpload, {
        attempts: 4,
        delayMs: 5000,
        pause: async () => waitWhileBeeDown(onBeeWait),
        onRetry: retry => setPhase(`Finalising storage… (retry ${retry})`),
      })
      const reference = result.reference
      const uploadHistoryAddress = result.historyAddress
      const uploadTagUid = result.tagUid

      // NOTE (#93): encrypted content refs are ACT-encrypted POINTERS, not
      // content addresses — stewardship can't verify them. The availability
      // check for encrypted drives happens on the public metadata WRAPPER
      // below (the first thing recipients resolve).
      let expiresAt: number
      try {
        const stamp = await beeApi.getStamp(driveId)
        expiresAt = Date.now() + stamp.batchTTL * 1000
      } catch {
        expiresAt = Date.now() + 3 * 30 * 24 * 60 * 60 * 1000
      }

      // Record FIRST, propagation after (#23): the local upload succeeded, so
      // the file's address must be persisted before the long network wait —
      // navigating away (or quitting) during propagation used to lose the
      // record entirely. pendingTagUid marks the row as still spreading; the
      // transfer tracker clears it centrally on completion.
      const pendingTag = !encrypted && uploadTagUid !== undefined ? uploadTagUid : undefined
      const newRecord: UploadRecord = {
        id: crypto.randomUUID(),
        name,
        hash: reference,
        size: entries.reduce((sum, e) => sum + e.file.size, 0),
        type,
        driveId,
        expiresAt,
        uploadedAt: Date.now(),
        hasFeed: false,
        isEncrypted: encrypted || undefined,
        actPublisher: encrypted ? addresses?.publicKey : undefined,
        actHistoryRef: uploadHistoryAddress || undefined,
        ...(encrypted && type !== 'file'
          ? { collectionPaths: uploadEntries.map(e => e.path), collectionIndex: indexDocument }
          : {}),
        ...(pendingTag !== undefined ? { pendingTagUid: pendingTag } : {}),
      }

      onAdd(newRecord)

      // The record's own row takes over from the in-progress one. Classic:
      // the tag entry (Step 2) replaces this transfer. Encrypted: it stays in
      // the sidebar until the shared file list below is updated too.
      if (!encrypted && uploadTagUid !== undefined) useTransfersStore.getState().remove(upId)
      else useTransfersStore.getState().update(upId, { recordId: newRecord.id })

      if (!encrypted && uploadTagUid !== undefined) {
        // #92 stage 2: follow the tag until the content is on the network —
        // through the global tracker (#4/#5), so the progress survives
        // navigation, feeds the sidebar indicator + propagation visual, and
        // rings the bell on completion.
        setPhase(UPLOAD_STEP_NETWORK)
        setProgress(0)
        setPropagationTagUid(uploadTagUid)
        const { complete } = await followTagPropagation(uploadTagUid, name, driveId, pct => setProgress(pct))

        setPropagationTagUid(null)

        if (!complete) setPhase('Still storing in the background…')
      }

      setProgress(null)

      // Update metadata feed for encrypted drives (enables live shared drive access)
      if (encrypted && addresses?.publicKey && uploadHistoryAddress) {
        try {
          const topic = await topicFromString(driveId + 'nook-drive-meta')
          // Build file list from localStorage + explicitly include the just-uploaded file
          // (localStorage write from onAdd may be batched by React)
          const existingRecords = JSON.parse(localStorage.getItem('swarm-drive') ?? '[]') as UploadRecord[]
          const existingFiles = existingRecords
            .filter((r: UploadRecord) => r.driveId === driveId && r.actHistoryRef && r.id !== newRecord.id)
            .map((r: UploadRecord) => ({
              name: r.name,
              reference: r.hash,
              historyRef: r.actHistoryRef,
              size: r.size,
            }))

          // Always include the just-uploaded file
          const driveFiles = [
            ...existingFiles,
            { name: newRecord.name, reference: newRecord.hash, historyRef: uploadHistoryAddress, size: newRecord.size },
          ]

          const metadata = JSON.stringify({ files: driveFiles })
          // The app encrypts it under the drive's latest history (grants included).
          const uploaded = await serverApi.uploadACTMetadata(driveId, metadata, currentHistoryRef)

          // Upload wrapper as raw bytes (not /bzz file) so feed reader can use /bytes
          const wrapper = JSON.stringify({ ref: uploaded.reference, history: uploaded.historyRef })
          const wrapperResult = await serverApi.uploadRawBytes(driveId, wrapper)

          await serverApi.createFeedUpdate(topic, wrapperResult.reference, driveId)
          onWrapperRef?.(wrapperResult.reference)
          // #93: the wrapper is PUBLIC bytes — a real address stewardship can
          // verify. Confirm the share chain is servable (soft: the ShareModal
          // gate is the hard stop).
          setPhase('Confirming availability…')
          await waitForRetrievable(wrapperResult.reference, { attempts: 2, delayMs: 4000 })
        } catch {
          // Feed update failed — not critical, drive still works without live sharing
        }
      }

      useTransfersStore.getState().finish(upId)
      onDone()
    } catch (err) {
      useTransfersStore.getState().finish(upId, 'failed')
      const msg = err instanceof Error ? err.message : 'Upload failed'

      if (msg.includes('402') || msg.toLowerCase().includes('overissued')) {
        setError('Drive is full. Create a new drive or extend this one.')
      } else {
        setError(msg)
      }

      setPhase('')
      setProgress(null)
    } finally {
      setUploading(false)
    }
  }

  function handleFileInput(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]

    if (!file) return
    void handleUpload([{ path: file.name, file }], file.name, 'file')
  }

  function handleDirInput(e: React.ChangeEvent<HTMLInputElement>) {
    if (!e.target.files?.length) return
    const { name, entries } = fileListToEntries(e.target.files)
    void handleUpload(entries, name, 'folder')
  }

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    setDragging(false)
    const item = e.dataTransfer.items[0]

    if (!item) return
    const fsEntry = item.webkitGetAsEntry?.()

    if (fsEntry?.isDirectory) {
      try {
        const { name, entries } = await readDroppedDirectory(item)
        void handleUpload(entries, name, 'folder')
      } catch {
        /* ignore */
      }
    } else {
      const file = e.dataTransfer.files[0]

      if (file) void handleUpload([{ path: file.name, file }], file.name, 'file')
    }
  }

  const visualTransfer =
    propagationTransfer ?? (encryptedTransfer && phase === UPLOAD_ENCRYPTED ? encryptedTransfer : undefined)

  if (uploading) {
    return (
      <div
        className="max-w-xl rounded-xl border p-6 mb-4 space-y-3"
        style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--border))' }}
      >
        <div className="flex items-center gap-2">
          <RefreshCw
            size={13}
            className={`shrink-0 ${propagationTransfer?.waiting === 'node' ? '' : 'animate-spin'}`}
            style={{ color: propagationTransfer?.waiting ? 'rgb(var(--fg-muted))' : 'rgb(var(--accent))' }}
          />
          <p className="text-sm tabular-nums" style={{ color: 'rgb(var(--fg-muted))' }}>
            {propagationTransfer?.waiting
              ? `Step 2 of 2 · ${waitLabel(propagationTransfer.waiting)}`
              : phase || 'Preparing…'}
            {/* Step 2 and encrypted uploads show their own numbers in the visual below. */}
            {!visualTransfer && progress !== null && progress > 0 && ` — ${progress}%`}
          </p>
        </div>
        {/* Stage 2 (#4): the propagation gets the full honest visual — real
            chunk counts, coarse ETA, dots moving at the network's real pace. */}
        {visualTransfer ? (
          <PropagationVisual transfer={visualTransfer} approxTotal={!propagationTransfer} />
        ) : (
          progress !== null && (
            <div className="h-1 rounded-full" style={{ backgroundColor: 'rgb(var(--border))' }}>
              <div
                className="h-1 rounded-full transition-all"
                style={{ width: `${progress}%`, backgroundColor: 'rgb(var(--accent))' }}
              />
            </div>
          )
        )}
      </div>
    )
  }

  return (
    <div className="max-w-xl mb-4 space-y-3">
      {/* Drop zone */}
      <div
        onDragOver={e => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false)
        }}
        onDrop={handleDrop}
        className="rounded-xl border-2 border-dashed transition-colors"
        style={{
          borderColor: dragging ? 'rgb(var(--accent))' : 'rgb(var(--border))',
          backgroundColor: dragging ? 'rgba(247,104,8,0.04)' : 'transparent',
        }}
      >
        <div className="flex flex-col items-center gap-3 py-12 px-6 text-center">
          <Upload size={26} style={{ color: 'rgb(var(--fg-muted))' }} />
          <div>
            <p className="text-sm font-medium" style={{ color: 'rgb(var(--fg))' }}>
              Drop a file or folder here
            </p>
            <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
              or click to browse —{' '}
              <button
                onClick={() => fileInputRef.current?.click()}
                className="underline"
                style={{ color: 'rgb(var(--fg-muted))' }}
              >
                file
              </button>
              {' · '}
              <button
                onClick={() => dirInputRef.current?.click()}
                className="underline"
                style={{ color: 'rgb(var(--fg-muted))' }}
              >
                folder
              </button>
            </p>
          </div>
        </div>
      </div>

      {error && (
        <p
          className="text-xs px-3 py-2 rounded text-center"
          style={{ backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444' }}
        >
          {error}
        </p>
      )}

      <button onClick={onDone} className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
        Cancel
      </button>

      <input ref={fileInputRef} type="file" className="hidden" onChange={handleFileInput} />
      <input
        ref={dirInputRef}
        type="file"
        className="hidden"
        // @ts-expect-error — webkitdirectory not in TS types
        webkitdirectory="true"
        onChange={handleDirInput}
      />
    </div>
  )
}

// ─── Main component ────────────────────────────────────────────────────────────

// ─── SharedDriveCard ──────────────────────────────────────────────────────────

/** A shared-drive download's transfer id: one per row — identical files share an address. */
function sharedDownloadId(driveId: string, ref: string, row: number): string {
  return `dl:shared:${driveId}:${ref}:${row}`
}

function SharedDriveCard({
  drive,
  focusKey,
  onRemove,
  onRefresh,
}: {
  drive: import('../hooks/useSharedDrives').SharedDrive
  /** Set when a link asked for this drive: open it and bring it into view. Changes on every such click. */
  focusKey?: string
  onRemove: () => void
  onRefresh?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)

  // Asked for by a link ("Open" on a message, a bell notice). Also runs when
  // this card first appears, so a drive whose data arrives a moment after the
  // page still opens.
  useEffect(() => {
    if (!focusKey) return
    setExpanded(true)
    cardRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focusKey])
  const [editingName, setEditingName] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [editingFrom, setEditingFrom] = useState(false)
  const [fromInput, setFromInput] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNote, setRefreshNote] = useState<string | null>(null)
  // Active downloads from this card, for per-file progress + re-attach (#18).
  // Select the stable array, filter outside (unstable selector snapshots
  // trip useSyncExternalStore's caching).
  const allTransfers = useTransfersStore(state => state.transfers)
  const sharedDownloads = allTransfers.filter(t => t.id.startsWith('dl:shared:'))

  // Auto-sync every 5 minutes for feed-based shared drives. Paused while
  // revoked (#16) — retrying an access we know is gone just makes noise; the
  // manual button remains the recovery path after a re-grant (#17).
  useEffect(() => {
    if (!drive.feedTopic || !drive.feedOwner || !onRefresh || drive.revokedAt) return

    const interval = setInterval(
      () => {
        handleRefresh()
      },
      5 * 60 * 1000,
    )

    return () => clearInterval(interval)
  }, [drive.feedTopic, drive.feedOwner, drive.revokedAt])

  // A drive message (access restored / an update, R4-15) asked for a sync —
  // run it now instead of waiting for the 5-minute timer or a manual click.
  useEffect(() => {
    if (!drive.syncRequestedAt || drive.revokedAt || refreshing) return
    handleRefresh()
    // eslint-disable-next-line
  }, [drive.syncRequestedAt])

  /** Persist changes to this drive's entry and re-render the list. */
  function persistDrive(changes: Partial<import('../hooks/useSharedDrives').SharedDrive>) {
    const drives: import('../hooks/useSharedDrives').SharedDrive[] = JSON.parse(
      localStorage.getItem('nook-shared-drives') ?? '[]',
    )
    const updated = drives.map(d => (d.id === drive.id ? { ...d, ...changes } : d))

    localStorage.setItem('nook-shared-drives', JSON.stringify(updated))
    sendDriveOps([{ kind: 'shared', op: 'patch', id: drive.id, changes: toPatch({ ...changes }) }])
    onRefresh?.()
  }

  async function handleRefresh() {
    if (!drive.feedTopic || !drive.feedOwner || !onRefresh) return
    setRefreshing(true)
    setRefreshNote(null)
    try {
      // Full re-read (#17): the wrapper carries its own (possibly rotated)
      // history — refresh must adopt it, exactly like re-adding the share
      // link does. A successful read after a re-grant self-heals the entry.
      const wrapperText = await serverApi.readFeed(drive.feedTopic, drive.feedOwner)
      const wrapper = JSON.parse(wrapperText) as { ref: string; history: string }
      const blob = await beeApi.downloadFileWithACT(wrapper.ref, drive.actPublisher, wrapper.history)
      const metadata = JSON.parse(await blob.text())

      persistDrive({
        files: metadata.files,
        reference: wrapper.ref,
        actHistoryRef: wrapper.history,
        revokedAt: undefined,
        syncRequestedAt: undefined,
      })
    } catch (e) {
      // Revoked-vs-transient (#16, round-3 refinement): the status code is
      // unreliable (Bee reports the decrypt failure as 404/500 depending on
      // path, not a clean 403). The reliable discriminator is the SHAPE of
      // the failure: the feed read already succeeded — network fine, wrapper
      // exists — so an HTTP failure on the encrypted download means we can't
      // DECRYPT: the owner rotated us out. A pure network/parse throw stays
      // transient. False positives self-heal: any later successful sync
      // clears the badge.
      if (/ACT download failed:/.test((e as Error).message ?? '')) {
        persistDrive({ revokedAt: Date.now(), syncRequestedAt: undefined })
      } else {
        setRefreshNote("Couldn't reach the drive right now — will retry.")
      }
    } finally {
      setRefreshing(false)
    }
  }

  // Look up label for the publisher key from grantee labels
  const granteeLabels: Record<string, string> = (() => {
    try {
      return JSON.parse(localStorage.getItem('nook-grantee-labels') ?? '{}')
    } catch {
      return {}
    }
  })()

  function findPublisherLabel(): string | undefined {
    const pubClean = drive.actPublisher.toLowerCase().replace('0x', '')

    for (const [key, label] of Object.entries(granteeLabels)) {
      const keyClean = key.toLowerCase().replace('0x', '')

      // D10: exact match only. The previous bidirectional `includes()` meant an
      // empty-string key matched every publisher, and any key that was a hex
      // substring of the publisher (or vice-versa) produced a false label.
      if (keyClean.length > 0 && keyClean === pubClean) return label
    }

    return undefined
  }

  const publisherLabel = drive.fromLabel ?? findPublisherLabel()

  function saveToLocalStorage(partial: Record<string, string>) {
    const drives: import('../hooks/useSharedDrives').SharedDrive[] = JSON.parse(
      localStorage.getItem('nook-shared-drives') ?? '[]',
    )
    const updated = drives.map(d => (d.id === drive.id ? { ...d, ...partial } : d))
    localStorage.setItem('nook-shared-drives', JSON.stringify(updated))
    sendDriveOps([{ kind: 'shared', op: 'patch', id: drive.id, changes: { ...partial } }])
  }

  async function downloadFile(ref: string, _fileHistoryRef: string, fileName: string, row: number) {
    // Tracked globally (#18): shared downloads get the same sidebar presence
    // and re-attach behavior as the other row types. Keyed by row, not only
    // by address — identical files share one Swarm address, and only the row
    // that was clicked is downloading.
    const transferId = sharedDownloadId(drive.id, ref, row)
    const transfers = useTransfersStore.getState()

    transfers.begin({ id: transferId, kind: 'download', name: fileName, phase: 'Downloading…' })
    transfers.update(transferId, { pct: 0 })
    try {
      // Use the drive's latest ACT history ref (from share link), not the file's individual history.
      // The drive history includes all grantees added after file upload.
      const blob = await beeApi.downloadFileWithACT(ref, drive.actPublisher, drive.actHistoryRef, pct =>
        useTransfersStore.getState().update(transferId, { pct }),
      )
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = fileName
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      useTransfersStore.getState().finish(transferId)
    } catch {
      useTransfersStore.getState().finish(transferId, 'failed')
      setRefreshNote(`Couldn't download “${fileName}” — access may have been removed or the content is unreachable.`)
    }
  }

  return (
    <div ref={cardRef} className="border-b" style={{ borderColor: 'rgb(var(--border))' }}>
      <div
        className="flex items-center gap-3 px-4 py-3 hover:bg-[rgb(var(--bg-surface))] transition-colors cursor-pointer"
        onClick={() => drive.files?.length && setExpanded(v => !v)}
      >
        {drive.files?.length ? (
          <span style={{ color: 'rgb(var(--fg-muted))' }}>
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        ) : (
          <span className="w-[13px]" />
        )}
        <Users size={14} className="shrink-0" style={{ color: 'rgb(var(--accent))' }} />

        {/* Drive name — editable */}
        {editingName ? (
          <input
            autoFocus
            value={nameInput}
            onChange={e => setNameInput(e.target.value)}
            onBlur={() => {
              if (nameInput.trim()) saveToLocalStorage({ name: nameInput.trim() })
              setEditingName(false)
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && nameInput.trim()) {
                saveToLocalStorage({ name: nameInput.trim() })
                setEditingName(false)
              }

              if (e.key === 'Escape') setEditingName(false)
            }}
            onClick={e => e.stopPropagation()}
            className="text-sm font-medium bg-transparent border-b outline-none flex-1 min-w-0"
            style={{ borderColor: 'rgb(var(--accent))', color: 'rgb(var(--fg))' }}
          />
        ) : (
          <span className="text-sm font-medium truncate flex-1 group/name flex items-center gap-1 min-w-0">
            <span className="truncate">{drive.name}</span>
            {drive.revokedAt && (
              <span
                className="ml-1 text-[10px] font-sans font-medium px-1.5 py-0.5 rounded whitespace-nowrap"
                title="The owner removed your access. Files you could already open may still open (they were shared before the change). If you're re-invited, press refresh."
                style={{ backgroundColor: 'rgba(239,68,68,0.12)', color: '#ef4444' }}
              >
                access removed
              </span>
            )}
            <button
              onClick={e => {
                e.stopPropagation()
                setNameInput(drive.name)
                setEditingName(true)
              }}
              className="opacity-0 group-hover/name:opacity-100 transition-opacity shrink-0"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              <Pencil size={10} />
            </button>
          </span>
        )}

        <span className="text-xs shrink-0" style={{ color: 'rgb(var(--fg-muted))' }}>
          {drive.files?.length ? `${drive.files.length} file${drive.files.length !== 1 ? 's' : ''}` : ''}
        </span>

        {/* From label — editable */}
        {editingFrom ? (
          <input
            autoFocus
            value={fromInput}
            onChange={e => setFromInput(e.target.value)}
            onBlur={() => {
              if (fromInput.trim()) saveToLocalStorage({ fromLabel: fromInput.trim() })
              setEditingFrom(false)
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && fromInput.trim()) {
                saveToLocalStorage({ fromLabel: fromInput.trim() })
                setEditingFrom(false)
              }

              if (e.key === 'Escape') setEditingFrom(false)
            }}
            onClick={e => e.stopPropagation()}
            className="text-xs bg-transparent border-b outline-none w-24"
            style={{ borderColor: 'rgb(var(--accent))', color: 'rgb(var(--fg))' }}
            placeholder="Name"
          />
        ) : (
          <span
            className="text-xs shrink-0 group/from flex items-center gap-1"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            from {publisherLabel ?? `${drive.actPublisher.slice(0, 8)}…`}
            <button
              onClick={e => {
                e.stopPropagation()
                setFromInput(publisherLabel ?? '')
                setEditingFrom(true)
              }}
              className="opacity-0 group-hover/from:opacity-100 transition-opacity"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              <Pencil size={9} />
            </button>
          </span>
        )}
        {drive.feedTopic && (
          <button
            onClick={async e => {
              e.stopPropagation()
              await handleRefresh()
            }}
            disabled={refreshing}
            className="shrink-0 w-6 h-6 flex items-center justify-center rounded transition-colors disabled:opacity-40"
            style={{ color: 'rgb(var(--accent))' }}
            title="Sync"
          >
            <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
          </button>
        )}
        <button
          onClick={e => {
            e.stopPropagation()
            onRemove()
          }}
          className="shrink-0 w-6 h-6 flex items-center justify-center rounded transition-colors hover:text-[rgb(var(--fg))]"
          style={{ color: 'rgb(var(--fg-muted))' }}
          title="Forget — removes it from your list"
        >
          <X size={12} />
        </button>
      </div>

      {refreshNote && (
        <p className="px-11 pb-2 text-[11px]" style={{ color: 'rgb(var(--fg-muted))' }}>
          {refreshNote}
        </p>
      )}
      {drive.revokedAt && (
        <p className="px-11 pb-2 text-[11px]" style={{ color: 'rgb(var(--fg-muted))' }}>
          The owner removed your access. Files below were shared before the change and may still open. If you're
          re-invited, press the sync button.
        </p>
      )}

      {expanded && drive.files && drive.files.length > 0 && (
        <div className="border-t py-2 px-6" style={{ borderColor: 'rgb(var(--border))' }}>
          {drive.files.map((file, row) => {
            const dl = sharedDownloads.find(t => t.id === sharedDownloadId(drive.id, file.reference, row))

            return (
              <div key={`${file.reference}:${row}`} className="flex items-center gap-3 px-2 py-2">
                <Lock size={12} style={{ color: 'rgb(var(--accent))' }} />
                <span className="text-xs font-medium flex-1 truncate">{file.name}</span>
                <span className="text-xs shrink-0" style={{ color: 'rgb(var(--fg-muted))' }}>
                  {formatBytes(file.size)}
                </span>
                {/* Live progress (#18) — same treatment family as owner rows */}
                {dl && dl.status === 'active' ? (
                  <span
                    className="text-[10px] uppercase tracking-widest font-semibold shrink-0 whitespace-nowrap tabular-nums"
                    style={{ color: 'rgb(var(--accent))' }}
                  >
                    {savingLabel(dl.pct ?? 0)}
                  </span>
                ) : (
                  <button
                    onClick={async () => downloadFile(file.reference, file.historyRef, file.name, row)}
                    className="shrink-0 w-6 h-6 flex items-center justify-center rounded transition-colors"
                    style={{ color: 'rgb(var(--fg-muted))' }}
                    title="Download"
                  >
                    <Download size={12} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function Drive() {
  const { toggle: toggleSidebar } = useSidebar()
  const { data: stamps } = useStamps()
  const { data: driveUsage } = useDriveUsage()
  const { data: wallet } = useWallet()
  const navigate = useNavigate()
  // Setup finishes on xDAI alone, but a drive needs xBZZ (R6-4): say so up
  // front instead of letting "New drive" fail.
  const noBzz = wallet !== undefined && BigInt(wallet.bzzBalance || '0') === BigInt(0)
  const { data: reclaimableData, isError: reclaimableFailed, refetch: refetchReclaimable } = useReclaimableDrives()
  const {
    records,
    folders,
    add: addRecord,
    remove,
    update: updateRecord,
    addFolder,
    removeFolder,
    renameFolder,
    moveToFolder,
    setEnsDomain,
  } = useUploadHistory()
  const { data: nodeAddresses } = useAddresses()
  const { gatewayUrl } = useAppStore()
  const location = useLocation()
  const driveMetadata = useDriveMetadata()
  const sharedDrives = useSharedDrives()
  const { signer } = useDerivedKey()
  const queryClient = useQueryClient()

  const [customDriveLabels, setCustomDriveLabels] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem('nook-drive-labels') ?? '{}')
    } catch {
      return {}
    }
  })

  // A rename shows right away (pending) and is saved as the drive's label on
  // the node, which every browser reads. The browser's own copy
  // (nook-drive-labels) is only a fallback for a drive the node has no label
  // for: preferring it showed an old name in a browser that had renamed the
  // drive earlier.
  const [pendingDriveLabels, setPendingDriveLabels] = useState<Record<string, string>>({})

  function driveLabel(batchID: string, nodeLabel?: string): string | undefined {
    return pendingDriveLabels[batchID] || nodeLabel || customDriveLabels[batchID] || undefined
  }

  function setLocalDriveLabel(batchID: string, name: string | null) {
    setCustomDriveLabels(prev => {
      const next = { ...prev }

      if (name === null) delete next[batchID]
      else next[batchID] = name
      try {
        localStorage.setItem('nook-drive-labels', JSON.stringify(next))
      } catch {
        // storage unavailable — the node's label still holds the name
      }

      return next
    })
  }

  function renameDrive(batchID: string, name: string) {
    setPendingDriveLabels(prev => ({ ...prev, [batchID]: name }))
    beeApi
      .renameStamp(batchID, name)
      .then(async () => {
        await queryClient.invalidateQueries({ queryKey: ['bee', 'stamps'] })
        setLocalDriveLabel(batchID, null)
      })
      .catch(() => {
        // Older node (no PATCH /stamps) or transient error — keep the name in this browser.
        setLocalDriveLabel(batchID, name)
      })
      .finally(() =>
        setPendingDriveLabels(prev => {
          const next = { ...prev }

          delete next[batchID]

          return next
        }),
      )
  }

  const [activeDriveId, setActiveDriveId] = useState<string | null>(null)
  const [showBuyModal, setShowBuyModal] = useState(false)
  const [expiredOpen, setExpiredOpen] = useState(false)
  const [showExtendModal, setShowExtendModal] = useState<string | null>(null) // batchID
  const [showShareModal, setShowShareModal] = useState<string | null>(null) // batchID
  // #135: when the "Notify recipients" prompt opens the modal, the bulk
  // update-notification fires automatically — one click, badges as feedback.
  const [shareAutoNotify, setShareAutoNotify] = useState(false)
  // After adding a file to a drive that's shared with others, prompt to notify them.
  const [updatedSharedDrive, setUpdatedSharedDrive] = useState(false)
  // Re-publish (re-encrypt under current ACT) progress, keyed nowhere — only one runs at a time.
  const [republishing, setRepublishing] = useState(false)
  // Per DRIVE (R4-5): a page-wide message leaked into every other drive's
  // share dialog ("Re-published…" on a drive nobody had access to).
  const [republishState, setRepublishState] = useState<{ driveId: string; text: string } | null>(null)
  const republishMsgFor = (driveId: string | null | undefined) =>
    driveId && republishState?.driveId === driveId ? republishState.text : null
  const [showAddSharedModal, setShowAddSharedModal] = useState(false)
  const [driveTab, setDriveTab] = useState<'mine' | 'shared'>('mine')
  // The shared drive a link asked for (/drive?tab=shared&shared=<id>); `key` makes a repeated click count again.
  const [focusShared, setFocusShared] = useState<{ id: string; key: string } | null>(null)
  const [addingFile, setAddingFile] = useState(false)
  // Whether a drive is encrypted comes from the app's drive data: until it's
  // loaded, this browser may not know — an upload then would go unencrypted.
  const driveDataStatus = useDriveDataStore(st => st.status)
  const [search, setSearch] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({})
  // Downloads live in the global transfers store (#5): the fetch keeps
  // updating the store after navigation, so a revisit re-attaches instead of
  // showing an idle row while bytes are still flowing.
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [ensRecordId, setEnsRecordId] = useState<string | null>(null)

  // Folder UI state
  const [openFolderId, setOpenFolderId] = useState<string | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | 'root' | null>(null)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')

  // Reset on sidebar click
  useEffect(() => {
    setActiveDriveId(null)
    setAddingFile(false)
    setSearch('')
    setOpenFolderId(null)
    // eslint-disable-next-line
  }, [location.key])

  // Deep link from the bell (#138): /drive?extend=<batchId> opens the drive
  // itself with the Extend modal on top — "view drive" must land ON the
  // decision, with the drive visible behind it for context. Keyed on
  // location.key so re-clicking the same notification reopens the modal.
  // (Declared after the sidebar-click reset above so this wins the same tick.)
  useEffect(() => {
    const extendId = new URLSearchParams(location.search).get('extend')

    if (extendId) {
      setActiveDriveId(extendId)
      setShowExtendModal(extendId)
    }
    // eslint-disable-next-line
  }, [location.key])

  // Deep link from the bell (#24): /drive?open=<batchId> lands INSIDE the
  // drive (e.g. "Stored on the network" completion), no modal on top.
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const openId = params.get('open')

    if (openId) setActiveDriveId(openId)

    // Drive-access messages + their bell entries land on Shared with me (R4-15).
    if (params.get('tab') === 'shared') {
      setActiveDriveId(null)
      setDriveTab('shared')
    }
    // …and on the one drive the message is about, opened and in view.
    const sharedId = params.get('shared')

    setFocusShared(sharedId ? { id: sharedId, key: location.key } : null)
    // eslint-disable-next-line
  }, [location.key])

  // Clear the per-drive prompts when switching drives.
  useEffect(() => {
    setUpdatedSharedDrive(false)
    setRepublishState(null)
  }, [activeDriveId])

  // Re-encrypt + re-upload a drive's files under its current ACT, then refresh
  // the shared metadata feed. Fixes access after a revoke rotated the key, and
  // pushes any deferred-only content onto the network. Clears the keyRotated flag.
  /** Resolves true when the drive's files are under its current key (also when there was nothing to do). */
  async function handleRepublish(driveId: string, historyOverride?: string): Promise<boolean> {
    const meta = driveMetadata.get(driveId)
    const driveRecords = records.filter(r => r.driveId === driveId)

    // Auto-run after a revoke: an empty drive has nothing to re-encrypt —
    // skip silently instead of surfacing "nothing to re-publish" as an error.
    if (historyOverride && !driveRecords.some(r => r.isEncrypted && r.actHistoryRef)) {
      // Nothing is under the old key, so nothing waits for a re-publish.
      driveMetadata.update(driveId, { keyRotated: false })

      return true
    }
    // actPublisher isn't stored on driveMetadata — it lives on the file records
    // (and equals this node's publicKey). Source it the same way the Share modal
    // does, falling back to the record / current node.
    const firstRec = driveRecords.find(r => r.actHistoryRef && r.actPublisher)
    const actPublisher = meta?.actPublisher || firstRec?.actPublisher || nodeAddresses?.publicKey
    // After a revoke the fresh history ref hasn't flushed into metadata state
    // yet — the caller passes it explicitly so re-publish chains from the
    // POST-rotation history (chaining from the old one would re-encrypt under
    // the revoked key).
    const currentHistoryRef = historyOverride || meta?.actHistoryRef || firstRec?.actHistoryRef

    if (!actPublisher || !currentHistoryRef) {
      setRepublishState({ driveId, text: 'This drive isn’t ready to re-publish yet.' })

      return false
    }
    setRepublishing(true)
    setRepublishState({ driveId, text: 'Starting…' })
    try {
      await republishDrive({
        onWrapperRef: ref => driveMetadata.update(driveId, { lastWrapperRef: ref }),
        driveId,
        records: driveRecords,
        actPublisher,
        currentHistoryRef,
        onProgress: text => setRepublishState({ driveId, text }),
        onRecordUpdate: (id, changes) => updateRecord(id, changes),
      })
      driveMetadata.update(driveId, { keyRotated: false })
      setRepublishState({ driveId, text: 'Re-published — everyone with access can open all files again.' })

      return true
    } catch (e) {
      setRepublishState({ driveId, text: `Re-publish failed: ${(e as Error).message}` })

      return false
    } finally {
      setRepublishing(false)
    }
  }

  // Auto-extend settings (#129) — drives with keep-alive show a marker on
  // their TTL pill; the Extend modal owns editing.
  const { data: autoExtendData } = useQuery({
    queryKey: ['server', 'auto-extend'],
    queryFn: serverApi.getAutoExtend,
    refetchInterval: 60_000,
    retry: false,
  })
  const autoExtendSettings = autoExtendData?.settings ?? {}

  // Reclaimable drives (#99) render as their own card type; their batches also
  // appear on the node's stamp list, so filter them out of the classic cards.
  // Expired ones (#106) move out of the main list into a collapsed section.
  const reclaimableDrives = (reclaimableData ?? []).filter(d => d.expired !== true)
  const expiredDrives = (reclaimableData ?? []).filter(d => d.expired === true)
  // Reclaimable batches render as their own cards; the system batch (#130,
  // "Identity & messages" in Settings) is not a drive at all.
  // Until the deletable-drive list has loaded, a deletable drive can't be told
  // from a normal one — and a normal upload or "Add space" on it damages it.
  // So no normal drive is shown, opened or extended before then.
  const drivesKnown = reclaimableData !== undefined
  const allStamps = classicDriveStamps(stamps, reclaimableIdSet(reclaimableData))
  const drivesNotLoaded = (
    <div className="flex items-center gap-2 py-10 justify-center text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
      {reclaimableFailed ? (
        <>
          Couldn’t load your drives.
          <button onClick={() => void refetchReclaimable()} className="underline font-semibold">
            Try again
          </button>
        </>
      ) : (
        <>
          <RefreshCw size={14} className="animate-spin" />
          Loading your drives…
        </>
      )}
    </div>
  )
  const driveCount = allStamps.length + reclaimableDrives.length

  function copyHash(id: string, hash: string) {
    navigator.clipboard.writeText(`${gatewayUrl}/bzz/${hash}/`)
    setCopiedId(id)
    setTimeout(() => setCopiedId(null), 2000)
  }

  async function handleDownload(id: string, hash: string, name: string) {
    const transferId = `dl:${id}`
    const transfers = useTransfersStore.getState()
    // The drive the file is in — the sidebar indicator opens it (R5-1).
    const downloadDriveId = records.find(r => r.id === id)?.driveId ?? activeDriveId ?? undefined

    transfers.begin({ id: transferId, kind: 'download', name, driveId: downloadDriveId, phase: 'Downloading…' })
    transfers.update(transferId, { pct: 0 })
    setDownloadErrors(({ [id]: _cleared, ...rest }) => rest)
    try {
      // Check if file is encrypted — find the record and its drive metadata
      const record = records.find(r => r.id === id)
      const actOptions =
        record?.isEncrypted && record?.actPublisher && record?.actHistoryRef
          ? { actPublisher: record.actPublisher, actHistoryRef: record.actHistoryRef }
          : undefined

      await downloadFromSwarm(hash, name, pct => useTransfersStore.getState().update(transferId, { pct }), actOptions)
      useTransfersStore.getState().finish(transferId)
    } catch (error) {
      useTransfersStore.getState().finish(transferId, 'failed')
      // Surface failures (#105) inline on the row with a retry (R3b-1b) — a
      // silent catch left users with no feedback, and an alert blocked the page.
      setDownloadErrors(prev => ({ ...prev, [id]: friendlyError(error, 'Download failed — please try again.') }))
    }
  }

  const activeDrive = activeDriveId ? allStamps.find(s => s.batchID === activeDriveId) : null
  const driveRecords = activeDriveId ? records.filter(r => r.driveId === activeDriveId) : []
  // Uploads still in their first step (R5-2): shown as rows in their drive
  // until the upload's record takes over. Select the stable list, filter below.
  const allTransfers = useTransfersStore(state => state.transfers)

  const updatingRecord = records.find(r => r.id === updatingId)
  // Search the unfiltered stamp list: Extend must also work for reclaimable
  // drives (top-up only changes TTL, the slot ledger is untouched)
  const extendingStamp =
    showExtendModal && drivesKnown
      ? (stamps ?? []).find(s => s.batchID.toLowerCase() === showExtendModal.toLowerCase())
      : null
  const extendingDeletable = Boolean(
    extendingStamp &&
    (reclaimableData ?? []).some(d => d.batchId.toLowerCase() === extendingStamp.batchID.toLowerCase()),
  )

  // Search: flat list across active drives only (exclude expired stamps)
  const activeBatchIds = new Set(allStamps.map(s => s.batchID))
  const searchResults = search
    ? records.filter(r => r.name.toLowerCase().includes(search.toLowerCase()) && activeBatchIds.has(r.driveId))
    : []

  // ── Root view ────────────────────────────────────────────────────────────────

  if (!activeDriveId) {
    return (
      <div className="p-6">
        {/* Header */}
        <div className="flex items-center gap-3 mb-4">
          <button
            onClick={toggleSidebar}
            aria-label="Toggle sidebar"
            className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors hover:bg-white/[0.04] shrink-0"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <PanelLeft size={16} />
          </button>

          <Tabs value={driveTab} onValueChange={v => setDriveTab(v as 'mine' | 'shared')}>
            <TabsList>
              <TabsTrigger value="mine">My drives{driveCount > 0 ? ` (${driveCount})` : ''}</TabsTrigger>
              <TabsTrigger value="shared">
                Shared with me{sharedDrives.drives.length > 0 ? ` (${sharedDrives.drives.length})` : ''}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="flex-1" />

          <div className="relative w-[280px] shrink-0">
            <Search
              size={12}
              className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'rgb(var(--fg-muted))' }}
            />
            <input
              type="text"
              placeholder="Search all files…"
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="w-full pl-7 pr-3 py-1.5 rounded-lg border text-xs focus:outline-none"
              style={{
                backgroundColor: 'rgb(var(--bg-surface))',
                color: 'rgb(var(--fg))',
                borderColor: 'rgb(var(--border))',
              }}
            />
          </div>

          {driveTab === 'mine' ? (
            <button
              onClick={() => setShowBuyModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 mr-[52px]"
              style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
            >
              <Plus size={12} />
              New drive
            </button>
          ) : (
            <button
              onClick={() => setShowAddSharedModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 mr-[52px]"
              style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
            >
              <Plus size={12} />
              Add shared drive
            </button>
          )}
        </div>

        {/* Content */}
        {search ? (
          <div>
            {searchResults.length === 0 ? (
              <p className="text-xs text-center py-8" style={{ color: 'rgb(var(--fg-muted))' }}>
                No files match "{search}"
              </p>
            ) : (
              <div className="divide-y" style={{ borderColor: 'rgb(var(--border))' }}>
                {searchResults.map(record => (
                  <RecordRow
                    key={record.id}
                    record={record}
                    liveExpiresAt={liveExpiresAt(record)}
                    copiedId={copiedId}
                    downloadErrors={downloadErrors}
                    gatewayUrl={gatewayUrl}
                    onCopy={copyHash}
                    onUpdate={setUpdatingId}
                    onDownload={handleDownload}
                    onRemove={remove}
                    onSetENS={setEnsRecordId}
                    reserveEnsSlot={searchResults.some(r => r.type === 'website')}
                  />
                ))}
              </div>
            )}
          </div>
        ) : driveTab === 'shared' ? (
          /* Shared drives tab */
          sharedDrives.drives.length === 0 ? (
            <p className="text-xs text-center py-8" style={{ color: 'rgb(var(--fg-muted))' }}>
              No shared drives yet. When someone shares a drive with you, paste the share link here.
            </p>
          ) : (
            <div className="border-t" style={{ borderColor: 'rgb(var(--border))' }}>
              {sharedDrives.drives.map(drive => (
                <SharedDriveCard
                  key={drive.id}
                  drive={drive}
                  focusKey={focusShared?.id === drive.id ? focusShared.key : undefined}
                  onRemove={() => sharedDrives.remove(drive.id)}
                  onRefresh={() => sharedDrives.reload()}
                />
              ))}
            </div>
          )
        ) : stamps === undefined ? null : !drivesKnown ? (
          drivesNotLoaded
        ) : driveCount === 0 && expiredDrives.length === 0 ? (
          /* Empty state */
          <div className="flex flex-col items-center justify-center py-20 gap-4 text-center">
            <div
              className="w-12 h-12 rounded-full flex items-center justify-center"
              style={{ backgroundColor: 'rgb(var(--bg-surface))' }}
            >
              <HardDrive size={20} style={{ color: 'rgb(var(--fg-muted))' }} />
            </div>
            <div>
              <p className="text-sm font-medium">No drives yet</p>
              <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
                {noBzz
                  ? 'Add xBZZ to your node wallet to create your first drive — it pays for the storage.'
                  : 'Create a drive to start storing files.'}
              </p>
            </div>
            {noBzz ? (
              <button
                onClick={() => navigate('/account?tab=wallet')}
                className="mt-2 px-4 py-2 rounded-lg text-sm font-semibold"
                style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
              >
                Open wallet
              </button>
            ) : (
              <button
                onClick={() => setShowBuyModal(true)}
                className="mt-2 px-4 py-2 rounded-lg text-sm font-semibold"
                style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
              >
                New drive
              </button>
            )}
          </div>
        ) : (
          /* Drive list */
          <div className="border-t" style={{ borderColor: 'rgb(var(--border))' }}>
            {reclaimableDrives.map(drive => (
              <ReclaimableDriveCard
                key={drive.batchId}
                drive={drive}
                stamp={stamps?.find(s => s.batchID.toLowerCase() === drive.batchId)}
                customName={driveLabel(
                  drive.batchId,
                  stamps?.find(s => s.batchID.toLowerCase() === drive.batchId)?.label,
                )}
                autoExtendOn={autoExtendSettings[drive.batchId]?.enabled}
                autoExtendMonths={autoExtendSettings[drive.batchId]?.months}
                autoExtendUpcoming={Boolean(autoExtendSettings[drive.batchId]?.notifiedUpcomingAt)}
                autoExtendFailed={Boolean(autoExtendSettings[drive.batchId]?.lastFailure)}
                autoExtendFailedReason={autoExtendSettings[drive.batchId]?.lastFailure?.reason}
                onAutoExtend={() => setShowExtendModal(drive.batchId)}
                onOpen={() => setActiveDriveId(drive.batchId)}
                onExtend={() => setShowExtendModal(drive.batchId)}
                onRename={name => renameDrive(drive.batchId, name)}
              />
            ))}
            {allStamps.map(stamp => (
              <DriveCard
                key={stamp.batchID}
                stamp={stamp}
                records={records.filter(r => r.driveId === stamp.batchID)}
                folders={folders.filter(f => f.driveId === stamp.batchID)}
                gatewayUrl={gatewayUrl}
                copiedId={copiedId}
                autoExtendOn={autoExtendSettings[stamp.batchID.toLowerCase()]?.enabled}
                autoExtendMonths={autoExtendSettings[stamp.batchID.toLowerCase()]?.months}
                autoExtendUpcoming={Boolean(autoExtendSettings[stamp.batchID.toLowerCase()]?.notifiedUpcomingAt)}
                autoExtendFailed={Boolean(autoExtendSettings[stamp.batchID.toLowerCase()]?.lastFailure)}
                autoExtendFailedReason={autoExtendSettings[stamp.batchID.toLowerCase()]?.lastFailure?.reason}
                onAutoExtend={() => setShowExtendModal(stamp.batchID)}
                customName={driveLabel(stamp.batchID, stamp.label)}
                encrypted={driveMetadata.isEncrypted(stamp.batchID)}
                granteeCount={driveMetadata.get(stamp.batchID)?.granteeCount}
                wrapperRef={driveMetadata.get(stamp.batchID)?.lastWrapperRef}
                onOpen={folderId => {
                  setActiveDriveId(stamp.batchID)

                  if (folderId) setOpenFolderId(folderId)
                }}
                onShare={() => setShowShareModal(stamp.batchID)}
                onExtend={() => setShowExtendModal(stamp.batchID)}
                onRename={name => renameDrive(stamp.batchID, name)}
                onCopy={copyHash}
                onUpdate={setUpdatingId}
                onDownload={handleDownload}
                onRemove={remove}
                onSetENS={setEnsRecordId}
                onMoveToFolder={moveToFolder}
              />
            ))}

            {/* Expired drives (#106): collapsed record of drives whose storage
                period ran out with files still on them. Empty expired drives
                are cleaned up server-side and never appear here. */}
            {expiredDrives.length > 0 && (
              <div className="border-t" style={{ borderColor: 'rgb(var(--border))' }}>
                <button
                  onClick={() => setExpiredOpen(v => !v)}
                  className="w-full flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium transition-colors hover:bg-[rgb(var(--bg-surface))]"
                  style={{ color: 'rgb(var(--fg-muted))' }}
                >
                  {expiredOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  Expired ({expiredDrives.length})
                </button>
                {expiredOpen &&
                  expiredDrives.map(drive => (
                    <ExpiredDriveRow
                      key={drive.batchId}
                      drive={drive}
                      customName={driveLabel(drive.batchId)}
                      onOpen={() => setActiveDriveId(drive.batchId)}
                    />
                  ))}
              </div>
            )}
          </div>
        )}

        {showAddSharedModal && (
          <AddSharedDriveModal
            myPublicKey={nodeAddresses?.publicKey}
            onClose={() => setShowAddSharedModal(false)}
            onAdd={drive => sharedDrives.add(drive)}
          />
        )}

        {showBuyModal && (
          <BuyDriveModal
            onClose={() => setShowBuyModal(false)}
            onCreated={(batchId, encrypted) => {
              if (encrypted) {
                driveMetadata.set(batchId, {
                  encrypted: true,
                  creatorWpub: signer?.getAddress() ?? undefined,
                })
              }
            }}
          />
        )}
        {extendingStamp && (
          <ExtendModal stamp={extendingStamp} deletable={extendingDeletable} onClose={() => setShowExtendModal(null)} />
        )}
        {showShareModal &&
          (() => {
            const meta = driveMetadata.get(showShareModal)
            const stamp = allStamps.find(s => s.batchID === showShareModal)
            const driveRecordsForShare = records.filter(r => r.driveId === showShareModal)
            const firstRef = driveRecordsForShare.find(r => r.actHistoryRef)

            return (
              <ShareModal
                autoNotify={shareAutoNotify}
                driveName={driveLabel(showShareModal, stamp?.label) || 'Encrypted drive'}
                stampId={showShareModal}
                actPublisher={meta?.actPublisher || firstRef?.actPublisher}
                actHistoryRef={meta?.actHistoryRef || firstRef?.actHistoryRef}
                granteeRef={meta?.granteeRef}
                myPublicKey={nodeAddresses?.publicKey}
                beeAddress={nodeAddresses?.ethereum}
                files={driveRecordsForShare
                  .filter(r => r.actHistoryRef && r.actPublisher)
                  .map(r => ({ name: r.name, reference: r.hash, historyRef: r.actHistoryRef!, size: r.size }))}
                onClose={() => {
                  setShowShareModal(null)
                  setShareAutoNotify(false)
                }}
                onWrapperRef={ref => driveMetadata.update(showShareModal, { lastWrapperRef: ref })}
                onGranteeCount={n => driveMetadata.update(showShareModal, { granteeCount: n })}
                onUpdate={async ({ granteeRef, historyRef, granteeCount, keyRotated }) => {
                  driveMetadata.update(showShareModal, {
                    granteeRef,
                    actHistoryRef: historyRef,
                    granteeCount,
                    ...(keyRotated ? { keyRotated: true } : {}),
                  })

                  // A revoke rotated the key: without a re-publish, EVERY
                  // grantee (remaining or re-added) is locked out of the
                  // existing content. Run it automatically — the manual
                  // button stays as the retry path. historyRef is passed
                  // explicitly because the metadata state hasn't flushed yet.
                  if (!keyRotated) return true

                  return republishing ? false : handleRepublish(showShareModal, historyRef)
                }}
                keyRotated={driveMetadata.get(showShareModal)?.keyRotated}
                republishing={republishing}
                republishMsg={republishMsgFor(showShareModal)}
                onRepublish={() => void handleRepublish(showShareModal)}
              />
            )
          })()}
        {updatingRecord && <UpdateFeedModal record={updatingRecord} onClose={() => setUpdatingId(null)} />}
        {ensRecordId &&
          (() => {
            const rec = records.find(r => r.id === ensRecordId)

            if (!rec) return null

            return (
              <ENSModal
                isOpen
                onClose={() => setEnsRecordId(null)}
                swarmHash={rec.hash}
                feedManifest={rec.feedManifestAddress}
                currentDomain={rec.ensDomain}
                onLinked={domain => {
                  setEnsDomain(ensRecordId, domain)
                  setEnsRecordId(null)
                }}
              />
            )
          })()}
      </div>
    )
  }

  // ── Reclaimable drive view (#99) ─────────────────────────────────────────────
  // Files live in the server ledger (not upload history); delete really frees
  // capacity, so this drive type gets its own detail view.

  // Expired drives included: an expired deletable drive opens this view too
  // (read-only, with its lost files listed) — not the normal drive view.
  const activeReclaimable = findReclaimableDrive(reclaimableData, activeDriveId)

  if (activeReclaimable) {
    return (
      <>
        <ReclaimableDriveView
          drive={activeReclaimable}
          stamp={stamps?.find(s => s.batchID.toLowerCase() === activeReclaimable.batchId)}
          customName={driveLabel(
            activeReclaimable.batchId,
            stamps?.find(s => s.batchID.toLowerCase() === activeReclaimable.batchId)?.label,
          )}
          onBack={() => setActiveDriveId(null)}
        />
        {/* Bell deep link opens the drive with the Extend modal on top (#138) */}
        {extendingStamp && (
          <ExtendModal stamp={extendingStamp} deletable={extendingDeletable} onClose={() => setShowExtendModal(null)} />
        )}
      </>
    )
  }

  // Opened by a link (/drive?open=, /drive?extend=) before the deletable-drive
  // list has loaded: it may be a deletable drive, so the normal drive view
  // (with its normal upload) must not show for it yet.
  if (!drivesKnown) {
    return (
      <div className="p-6">
        <button
          onClick={() => setActiveDriveId(null)}
          className="text-xs underline"
          style={{ color: 'rgb(var(--fg-muted))' }}
        >
          ← All drives
        </button>
        {drivesNotLoaded}
      </div>
    )
  }

  // ── Folder helpers ───────────────────────────────────────────────────────────

  function commitNewFolder() {
    if (newFolderName.trim() && activeDriveId) {
      addFolder(newFolderName.trim(), activeDriveId, openFolderId ?? undefined)
    }
    setCreatingFolder(false)
    setNewFolderName('')
  }

  function handleFolderDrop(e: React.DragEvent, folderId: string) {
    e.preventDefault()
    const recordId = e.dataTransfer.getData('recordId')

    if (recordId) moveToFolder(recordId, folderId)
    setDragOverId(null)
    setDraggingId(null)
  }

  function handleRootDrop(e: React.DragEvent) {
    e.preventDefault()
    const recordId = e.dataTransfer.getData('recordId')

    if (recordId) moveToFolder(recordId, null)
    setDragOverId(null)
    setDraggingId(null)
  }

  function handleRecordDragStart(e: React.DragEvent, id: string) {
    e.dataTransfer.setData('recordId', id)
    setDraggingId(id)
  }

  // Per-file expiry from the drive's LIVE stamp TTL — matches what the drive
  // list shows. The record's own expiresAt (frozen at upload) is only the
  // fallback when the stamp isn't in Bee's list.
  function liveExpiresAt(record: UploadRecord): number | undefined {
    const stamp = stamps?.find(s => s.batchID === record.driveId)

    return stamp?.usable ? Date.now() + stamp.batchTTL * 1000 : undefined
  }

  const commonRowProps = {
    copiedId,
    downloadErrors,
    gatewayUrl,
    onCopy: copyHash,
    onUpdate: setUpdatingId,
    onDownload: handleDownload,
    onRemove: remove,
    onSetENS: setEnsRecordId,
    reserveEnsSlot: driveRecords.some(r => r.type === 'website'),
    onDragStart: handleRecordDragStart,
    onDragEnd: () => {
      setDraggingId(null)
      setDragOverId(null)
    },
  }

  function renderFolder(folder: DriveFolder, depth: number): React.ReactElement {
    const childFolders = folders.filter(f => f.parentFolderId === folder.id)
    const folderRecords = driveRecords.filter(r => r.folderId === folder.id)

    return (
      <FolderCard
        key={folder.id}
        name={folder.name}
        files={folderRecords.length}
        folders={childFolders.length}
        compact={depth > 0}
        highlighted={dragOverId === folder.id}
        deleteTitle="Delete folder — files inside move back to the drive root"
        onOpen={() => setOpenFolderId(folder.id)}
        onRename={name => renameFolder(folder.id, name)}
        onDelete={() => removeFolder(folder.id, folders)}
        onDragOver={e => {
          e.preventDefault()
          setDragOverId(folder.id)
        }}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverId(null)
        }}
        onDrop={e => handleFolderDrop(e, folder.id)}
      />
    )
  }

  // ── Drive view ───────────────────────────────────────────────────────────────

  const driveName = activeDrive?.label || (activeDriveId ? `${activeDriveId.slice(0, 8)}…` : 'Drive')

  // Folders and records scoped to the active drive + current folder view
  const driveFolders = folders.filter(f => f.driveId === activeDriveId)
  const openFolder = openFolderId ? (driveFolders.find(f => f.id === openFolderId) ?? null) : null
  const visibleFolders = openFolderId
    ? driveFolders.filter(f => f.parentFolderId === openFolderId)
    : driveFolders.filter(f => !f.parentFolderId)
  const visibleRecords = openFolderId
    ? driveRecords.filter(r => r.folderId === openFolderId)
    : driveRecords.filter(r => !r.folderId)
  // Newest upload still running for this drive: a new upload, its network
  // step, or a site update.
  const resumedUpload = allTransfers
    .filter(
      t =>
        t.status === 'active' &&
        t.kind === 'upload' &&
        t.driveId === activeDriveId &&
        (t.id.startsWith('up:') || t.id.startsWith('tag:') || t.id.startsWith('upd:')),
    )
    .sort((a, b) => b.startedAt - a.startedAt)[0]
  const pendingUploads = allTransfers.filter(
    t =>
      t.id.startsWith('up:') &&
      t.driveId === activeDriveId &&
      !t.recordId &&
      t.status !== 'done' &&
      (t.folderId ?? null) === (openFolderId ?? null),
  )

  return (
    <div className="p-6">
      {/* Breadcrumb */}
      {openFolderId ? (
        <div className="flex items-center gap-2 mb-6">
          <button
            onClick={() => {
              setOpenFolderId(null)
              setCreatingFolder(false)
            }}
            className="flex items-center gap-1.5 text-xs transition-colors"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <ArrowLeft size={13} />
            {driveName}
          </button>
          <span style={{ color: 'rgb(var(--fg-muted))' }}>/</span>
          <span className="flex-1 text-sm font-medium">{openFolder?.name}</span>
          <button
            onClick={() => setAddingFile(v => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0"
            style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
          >
            <Upload size={12} />
            Upload
          </button>
          <button
            onClick={() => {
              setCreatingFolder(true)
              setNewFolderName('')
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium shrink-0"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <FolderPlus size={12} />
            New subfolder
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2 mb-6">
          <button
            onClick={() => {
              setActiveDriveId(null)
              setAddingFile(false)
            }}
            className="flex items-center gap-1.5 text-xs transition-colors"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <ArrowLeft size={13} />
            Drive
          </button>
          <span style={{ color: 'rgb(var(--fg-muted))' }}>/</span>
          <span className="flex-1 text-sm font-medium">{driveName}</span>
          <button
            onClick={() => setAddingFile(v => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0"
            style={{ backgroundColor: 'rgb(var(--accent))', color: 'rgb(var(--primary-foreground))' }}
          >
            <Upload size={12} />
            Upload
          </button>
          <button
            onClick={() => {
              setCreatingFolder(true)
              setNewFolderName('')
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium shrink-0"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            <FolderPlus size={12} />
            Folder
          </button>
          {driveMetadata.isEncrypted(activeDriveId) && (
            <>
              <button
                onClick={() => setShowShareModal(activeDriveId)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium shrink-0"
                style={{ color: 'rgb(var(--accent))' }}
              >
                <Lock size={12} />
                Share
              </button>
              <button
                onClick={() => void handleRepublish(activeDriveId)}
                disabled={republishing}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium shrink-0 disabled:opacity-50"
                style={{ color: 'rgb(var(--fg-muted))' }}
                title="Re-encrypt & re-upload this drive's files under the current key — fixes access after a revoke, or content that never reached the network"
              >
                {republishing ? <RefreshCw size={12} className="animate-spin" /> : <Upload size={12} />}
                Re-publish
              </button>
            </>
          )}
        </div>
      )}

      {/* Re-publish prompt / progress (encrypted drives) */}
      {activeDriveId && (driveMetadata.get(activeDriveId)?.keyRotated || republishMsgFor(activeDriveId)) && (
        <div
          className="rounded-lg border px-4 py-2.5 flex items-center justify-between gap-3 mb-3"
          style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--accent))' }}
        >
          <p className="text-xs" style={{ color: 'rgb(var(--fg))' }}>
            {republishMsgFor(activeDriveId) ??
              'This drive’s key changed. Re-publish so the people you share it with can open the existing files.'}
          </p>
          {!republishing && driveMetadata.get(activeDriveId)?.keyRotated && (
            <button
              onClick={() => void handleRepublish(activeDriveId)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0"
              style={{ backgroundColor: 'rgb(var(--accent))', color: '#fff' }}
            >
              <Upload size={12} />
              Re-publish now
            </button>
          )}
        </div>
      )}

      {/* Notify recipients after updating a shared drive */}
      {updatedSharedDrive && activeDriveId && (
        <div
          className="rounded-lg border px-4 py-2.5 flex items-center justify-between gap-3 mb-3"
          style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--accent))' }}
        >
          <p className="text-xs" style={{ color: 'rgb(var(--fg))' }}>
            Drive updated — let the people you&apos;ve shared it with know.
          </p>
          <div className="flex items-center gap-3 shrink-0">
            <button
              onClick={() => {
                setShareAutoNotify(true)
                setShowShareModal(activeDriveId)
                setUpdatedSharedDrive(false)
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium"
              style={{ backgroundColor: 'rgb(var(--accent))', color: '#fff' }}
            >
              <Share2 size={12} />
              Notify recipients
            </button>
            <button
              onClick={() => setUpdatedSharedDrive(false)}
              className="text-xs"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Inline upload panel — or, when it's closed, the panel of an upload
          that is still running for this drive (re-attached from the tracker). */}
      {!addingFile && resumedUpload && <ResumedUploadPanel transfer={resumedUpload} />}
      {addingFile && driveDataStatus !== 'ready' && (
        <div
          className="rounded-lg border px-4 py-3 flex items-center gap-2 mb-3 text-xs"
          style={{
            backgroundColor: 'rgb(var(--bg-surface))',
            borderColor: 'rgb(var(--border))',
            color: 'rgb(var(--fg-muted))',
          }}
        >
          <RefreshCw size={14} className="animate-spin" />
          {driveDataStatus === 'loading' ? 'Loading your drive data…' : 'Couldn’t load your drive data — trying again…'}
        </div>
      )}
      {addingFile && driveDataStatus === 'ready' && (
        <AddFilePanel
          driveId={activeDriveId}
          space={
            activeDrive
              ? driveSpace(
                  depthToBytes(activeDrive.depth),
                  stampFillRatio(activeDrive),
                  records.filter(r => r.driveId === activeDriveId).reduce((sum, r) => sum + (r.size || 0), 0),
                  driveUsage?.[activeDrive.batchID.toLowerCase()],
                )
              : undefined
          }
          encrypted={driveMetadata.isEncrypted(activeDriveId)}
          actHistoryRef={driveMetadata.get(activeDriveId)?.actHistoryRef}
          onDone={() => setAddingFile(false)}
          onAdd={record => {
            addRecord({ ...record, folderId: openFolderId ?? undefined })

            // Drive shared with others? Offer to notify them of the new content.
            if ((driveMetadata.get(activeDriveId)?.granteeCount ?? 0) > 1) setUpdatedSharedDrive(true)
          }}
          onWrapperRef={ref => {
            driveMetadata.update(activeDriveId, { lastWrapperRef: ref })
          }}
          folderId={openFolderId ?? undefined}
        />
      )}

      {/* New folder inline input */}
      {creatingFolder && (
        <div
          className="rounded-lg border px-4 py-2.5 flex items-center gap-3 mb-3"
          style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--border))' }}
        >
          <FolderPlus size={14} style={{ color: 'rgb(var(--fg-muted))' }} />
          <input
            type="text"
            autoFocus
            value={newFolderName}
            onChange={e => setNewFolderName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') commitNewFolder()

              if (e.key === 'Escape') {
                setCreatingFolder(false)
                setNewFolderName('')
              }
            }}
            onBlur={commitNewFolder}
            placeholder={openFolderId ? 'Subfolder name…' : 'Folder name…'}
            className="flex-1 bg-transparent text-sm focus:outline-none"
            style={{ color: 'rgb(var(--fg))' }}
          />
          <span className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
            Enter to confirm
          </span>
        </div>
      )}

      {/* Folder tree */}
      {visibleFolders.length > 0 && (
        <div className="space-y-1 mb-3">{visibleFolders.map(folder => renderFolder(folder, 0))}</div>
      )}

      {/* Move to root drop zone — always rendered to avoid DOM insertion during drag */}
      <div
        onDragOver={
          draggingId
            ? e => {
                e.preventDefault()
                setDragOverId('root')
              }
            : undefined
        }
        onDragLeave={
          draggingId
            ? e => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverId(null)
              }
            : undefined
        }
        onDrop={
          draggingId
            ? e => {
                e.preventDefault()
                const recordId = e.dataTransfer.getData('recordId')

                if (recordId) moveToFolder(recordId, null)
                setDraggingId(null)
                setDragOverId(null)
              }
            : undefined
        }
        className={`rounded-lg border-2 border-dashed text-center text-xs transition-all ${
          draggingId ? 'px-4 py-3 mb-3 opacity-100' : 'h-0 overflow-hidden opacity-0 border-transparent'
        }`}
        style={
          draggingId
            ? {
                borderColor: dragOverId === 'root' ? 'rgb(var(--accent))' : 'rgb(var(--border))',
                color: dragOverId === 'root' ? 'rgb(var(--accent))' : 'rgb(var(--fg-muted))',
                backgroundColor: dragOverId === 'root' ? 'rgba(247,104,8,0.05)' : 'transparent',
              }
            : undefined
        }
      >
        Drop here to move out of folder
      </div>

      {/* Files / folder separator */}
      {visibleFolders.length > 0 && visibleRecords.length > 0 && (
        <div className="flex items-center gap-2 px-1 py-2">
          <div className="h-px flex-1" style={{ backgroundColor: 'rgb(var(--border))' }} />
          <span
            className="text-[10px] uppercase tracking-widest font-semibold px-1"
            style={{ color: 'rgb(var(--fg-muted))' }}
          >
            Files
          </span>
          <div className="h-px flex-1" style={{ backgroundColor: 'rgb(var(--border))' }} />
        </div>
      )}

      {/* Uploads still in their first step (R5-2) — same row treatment as
          a record that is storing on the network. */}
      {pendingUploads.length > 0 && (
        <div
          className={`divide-y ${visibleRecords.length > 0 ? 'border-b' : ''}`}
          style={{ borderColor: 'rgb(var(--border))' }}
        >
          {pendingUploads.map(t => (
            <PendingUploadRow
              key={t.id}
              transfer={t}
              encrypted={driveMetadata.isEncrypted(activeDriveId)}
              reserveEnsSlot={commonRowProps.reserveEnsSlot}
            />
          ))}
        </div>
      )}

      {/* File list */}
      {visibleRecords.length > 0 ? (
        <div
          onDragOver={
            !openFolderId
              ? e => {
                  e.preventDefault()
                  setDragOverId('root')
                }
              : undefined
          }
          onDragLeave={
            !openFolderId
              ? e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverId(null)
                }
              : undefined
          }
          onDrop={!openFolderId ? handleRootDrop : undefined}
          className="divide-y"
          style={{ borderColor: 'rgb(var(--border))' }}
        >
          {visibleRecords.map(record => (
            <RecordRow key={record.id} record={record} liveExpiresAt={liveExpiresAt(record)} {...commonRowProps} />
          ))}
        </div>
      ) : visibleFolders.length === 0 && pendingUploads.length === 0 && !addingFile && !creatingFolder ? (
        openFolderId ? (
          <div
            className="rounded-lg border-2 border-dashed px-4 py-10 text-center"
            style={{ borderColor: 'rgb(var(--border))' }}
          >
            <p className="text-sm" style={{ color: 'rgb(var(--fg-muted))' }}>
              This folder is empty
            </p>
            <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
              Upload files or drag them here from the drive
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-16 gap-3 text-center">
            <p className="text-sm" style={{ color: 'rgb(var(--fg-muted))' }}>
              This drive is empty.
            </p>
            <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
              Upload a file or create a folder.
            </p>
          </div>
        )
      ) : null}

      {updatingRecord && <UpdateFeedModal record={updatingRecord} onClose={() => setUpdatingId(null)} />}
      {ensRecordId &&
        (() => {
          const rec = records.find(r => r.id === ensRecordId)

          if (!rec) return null

          return (
            <ENSModal
              isOpen
              onClose={() => setEnsRecordId(null)}
              swarmHash={rec.hash}
              feedManifest={rec.feedManifestAddress}
              currentDomain={rec.ensDomain}
              onLinked={domain => {
                setEnsDomain(ensRecordId, domain)
                setEnsRecordId(null)
              }}
            />
          )
        })()}
      {showShareModal &&
        (() => {
          const meta = driveMetadata.get(showShareModal)
          const stamp = allStamps.find(s => s.batchID === showShareModal)
          const driveRecordsForShare = records.filter(r => r.driveId === showShareModal)
          const firstRef = driveRecordsForShare.find(r => r.actHistoryRef)

          return (
            <ShareModal
              autoNotify={shareAutoNotify}
              driveName={driveLabel(showShareModal, stamp?.label) || 'Encrypted drive'}
              stampId={showShareModal}
              actPublisher={meta?.actPublisher || firstRef?.actPublisher}
              actHistoryRef={meta?.actHistoryRef || firstRef?.actHistoryRef}
              granteeRef={meta?.granteeRef}
              myPublicKey={nodeAddresses?.publicKey}
              beeAddress={nodeAddresses?.ethereum}
              files={driveRecordsForShare
                .filter(r => r.actHistoryRef && r.actPublisher)
                .map(r => ({ name: r.name, reference: r.hash, historyRef: r.actHistoryRef!, size: r.size }))}
              onClose={() => {
                setShowShareModal(null)
                setShareAutoNotify(false)
              }}
              onWrapperRef={ref => driveMetadata.update(showShareModal, { lastWrapperRef: ref })}
              onGranteeCount={n => driveMetadata.update(showShareModal, { granteeCount: n })}
              onUpdate={async ({ granteeRef, historyRef, granteeCount, keyRotated }) => {
                driveMetadata.update(showShareModal, {
                  granteeRef,
                  actHistoryRef: historyRef,
                  granteeCount,
                  ...(keyRotated ? { keyRotated: true } : {}),
                })

                // Auto re-publish after a revoke — see the drive-detail modal's
                // onUpdate for the reasoning.
                if (!keyRotated) return true

                return republishing ? false : handleRepublish(showShareModal, historyRef)
              }}
              keyRotated={driveMetadata.get(showShareModal)?.keyRotated}
              republishing={republishing}
              republishMsg={republishMsgFor(showShareModal)}
              onRepublish={() => void handleRepublish(showShareModal)}
            />
          )
        })()}
      {/* Bell deep link opens the drive with the Extend modal on top (#138) */}
      {extendingStamp && (
        <ExtendModal stamp={extendingStamp} deletable={extendingDeletable} onClose={() => setShowExtendModal(null)} />
      )}
    </div>
  )
}
