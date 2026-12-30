/**
 * One line per drive on the drive list, the same for every drive type. The
 * two drive types work out their numbers differently (a normal drive from
 * Bee's batch, a deletable drive from its own slot ledger), so each has a
 * small adapter that fills a DriveRowView; this file only draws it.
 *
 * The pills (automatic extension, days left) are exported too: the view
 * inside a drive shows the same ones in its header.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Clock, Globe, Lock, Pencil, Recycle, RefreshCw } from 'lucide-react'

import DriveActionsMenu from './DriveActionsMenu'
import { driveColumns, sharedColumns, type DriveColumns } from '../lib/drive-columns'
import {
  uploadDayLabel,
  type DriveSortKey,
  type FileSortKey,
  type SharedSortKey,
  type SortChoice,
} from '../lib/list-sort'

// ── Marks ────────────────────────────────────────────────────────────────────

export interface AutoExtendMark {
  state: 'on' | 'upcoming' | 'failed'
  title: string
}

/** The automatic-extension mark of a drive, or null when it is off. */
export function autoExtendMark(input: {
  on?: boolean
  months?: number
  upcoming?: boolean
  failed?: boolean
  failedReason?: string
}): AutoExtendMark | null {
  if (!input.on) return null

  if (input.failed) {
    return {
      state: 'failed',
      title: `Couldn't extend automatically${input.failedReason ? `: ${input.failedReason}` : ''} — click to change it, or add xBZZ`,
    }
  }

  if (input.upcoming) {
    return {
      state: 'upcoming',
      title: 'Automatic extension coming up in the next days — click for details or to turn it off',
    }
  }
  const by = input.months ? ` by ${input.months} month${input.months === 1 ? '' : 's'}` : ''

  return {
    state: 'on',
    title: `Extends automatically${by} when under 10 days remain — click to change or turn off`,
  }
}

const AUTO_EXTEND_STYLE: Record<AutoExtendMark['state'], { backgroundColor: string; color: string }> = {
  failed: { backgroundColor: 'rgba(239,68,68,0.12)', color: '#ef4444' },
  upcoming: { backgroundColor: 'rgba(245,158,11,0.12)', color: '#f59e0b' },
  on: { backgroundColor: 'rgba(74,222,128,0.1)', color: '#4ade80' },
}

export function AutoExtendPill({
  mark,
  onClick,
  compact = false,
}: {
  mark: AutoExtendMark
  onClick?: () => void
  /** Icon only, for a narrow list; the tooltip still says what it is. */
  compact?: boolean
}) {
  return (
    <button
      onClick={e => {
        e.stopPropagation()
        onClick?.()
      }}
      className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium shrink-0 transition-colors hover:bg-white/10"
      style={AUTO_EXTEND_STYLE[mark.state]}
      title={mark.title}
    >
      <RefreshCw size={11} aria-label={compact ? 'auto-extend' : undefined} />
      {!compact && 'auto-extend'}
    </button>
  )
}

export interface DaysMark {
  /** "88d", or "Extending…" while paid-for time is not shown yet. */
  text: string
  /** Seven days or less: red. */
  critical: boolean
  /** Worth extending soon (30 days or less, or the drive is full): underlined. */
  underline: boolean
  title: string
}

/** The days-left pill. A click opens Extend — where the urgency shows is where the action is. */
export function DaysPill({ mark, onClick }: { mark: DaysMark; onClick: () => void }) {
  return (
    <button
      onClick={e => {
        e.stopPropagation()
        onClick()
      }}
      title={mark.title}
      className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full transition-colors hover:ring-1 whitespace-nowrap"
      style={
        mark.critical
          ? { backgroundColor: 'rgba(239,68,68,0.1)', color: '#ef4444' }
          : { backgroundColor: 'rgba(255,255,255,0.05)', color: 'rgb(var(--fg-muted))' }
      }
    >
      <Clock size={11} />
      <span className={mark.underline ? 'underline underline-offset-2' : undefined}>{mark.text}</span>
    </button>
  )
}

/** A name that turns into an input. Empty input keeps the old name. */
export function InlineRename({
  initial,
  className,
  onCommit,
  onCancel,
}: {
  initial: string
  className?: string
  onCommit: (name: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)

  function commit() {
    const name = value.trim()

    if (name && name !== initial) onCommit(name)
    else onCancel()
  }

  return (
    <input
      autoFocus
      value={value}
      onChange={e => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') commit()

        if (e.key === 'Escape') onCancel()
      }}
      onClick={e => e.stopPropagation()}
      placeholder="Name this drive…"
      aria-label="Drive name"
      className={`bg-transparent border-b outline-none flex-1 min-w-0 ${className ?? ''}`}
      style={{ borderColor: 'rgb(var(--accent))', color: 'rgb(var(--fg))' }}
    />
  )
}

// ── The row ──────────────────────────────────────────────────────────────────

/**
 * Columns: name | space | items | last upload | expires | menu. Which of them
 * show depends on the width of the list itself (lib/drive-columns): the
 * header and every row read the same answer, so they always line up.
 */
const ColumnsContext = createContext<DriveColumns>(driveColumns(null))
const WidthContext = createContext<number | null>(null)

/** The measured width of the list this row sits in; null before the first measure or outside a list. */
export function useListWidth(): number | null {
  return useContext(WidthContext)
}

export const ROW_GRID = 'grid items-center gap-x-4 px-4'

/** The drive list's frame: measures its own width and tells the header and rows which columns fit. */
export function DriveList({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number | null>(null)

  // Before paint: a narrow list never shows a frame with columns it has no room for.
  useLayoutEffect(() => {
    const el = ref.current

    if (!el) return
    setWidth(el.clientWidth)

    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) setWidth(Math.round(entry.contentRect.width))
    })

    observer.observe(el)

    return () => observer.disconnect()
  }, [])

  return (
    <div ref={ref} className="border-t min-w-0" style={{ borderColor: 'rgb(var(--border))' }}>
      <WidthContext.Provider value={width}>
        <ColumnsContext.Provider value={driveColumns(width)}>{children}</ColumnsContext.Provider>
      </WidthContext.Provider>
    </div>
  )
}

export interface DriveRowView {
  name: string
  /** False for a normal drive nobody named yet: the row asks for a name. */
  hasName: boolean
  encrypted?: { sharedWith?: number }
  deletable?: boolean
  website?: boolean
  /** Bought, not usable yet. */
  confirming?: boolean
  autoExtend: AutoExtendMark | null
  usage: {
    /** 0–100 */
    pct: number
    barColor: string
    text: string
    textColor: string
    title?: string
    barTitle?: string
  }
  items: { text: string; title?: string }
  lastUpload: number | null
  days: DaysMark | null
}

export default function DriveRow({
  view,
  extra,
  onOpen,
  onExtend,
  onAutoExtend,
  onShare,
  onRename,
}: {
  view: DriveRowView
  /** A mark only one drive type has (the availability warning of shared drives). */
  extra?: ReactNode
  onOpen: () => void
  onExtend: () => void
  onAutoExtend?: () => void
  onShare?: () => void
  onRename: (name: string) => void
}) {
  const [renaming, setRenaming] = useState(false)
  const columns = useContext(ColumnsContext)
  const { usage } = view

  return (
    <div
      className={`${ROW_GRID} h-[46px] border-b hover:bg-[rgb(var(--bg-surface))] transition-colors cursor-pointer`}
      style={{ borderColor: 'rgb(var(--border))', gridTemplateColumns: columns.template }}
      onClick={onOpen}
    >
      {/* Name and marks */}
      <div className="flex items-center gap-2 min-w-0 overflow-hidden">
        {renaming ? (
          <InlineRename
            initial={view.hasName ? view.name : ''}
            className="text-sm font-medium"
            onCommit={name => {
              onRename(name)
              setRenaming(false)
            }}
            onCancel={() => setRenaming(false)}
          />
        ) : !view.hasName ? (
          <button
            onClick={e => {
              e.stopPropagation()
              setRenaming(true)
            }}
            className="text-sm font-medium text-left min-w-0 truncate"
            style={{ color: 'rgb(var(--fg-muted))', fontStyle: 'italic' }}
          >
            Name this drive…
          </button>
        ) : (
          <span className="inline-flex items-center gap-1.5 min-w-0 group/drivename" title={view.name}>
            <span className="text-sm font-medium truncate min-w-0">{view.name}</span>
            <button
              onClick={e => {
                e.stopPropagation()
                setRenaming(true)
              }}
              className="opacity-0 group-hover/drivename:opacity-100 focus-visible:opacity-100 transition-opacity shrink-0"
              style={{ color: 'rgb(var(--fg-muted))' }}
              aria-label={`Rename ${view.name}`}
            >
              <Pencil size={13} />
            </button>
          </span>
        )}

        {/* The marks give way before the name does (they shrink a thousand
            times faster), and are cut off rather than squeezing it out. */}
        <div className="flex items-center gap-2 min-w-0 overflow-hidden shrink-[1000]">
          {/* What kind of drive it is: small icons, the words are in the tooltip. */}
          {view.encrypted && (
            <span
              className="inline-flex items-center gap-1 text-xs shrink-0"
              style={{ color: '#60a5fa' }}
              title={
                view.encrypted.sharedWith
                  ? `Encrypted · shared with ${view.encrypted.sharedWith}`
                  : 'Encrypted — only you can open it'
              }
            >
              <Lock size={12} aria-label="Encrypted" />
              {view.encrypted.sharedWith ? (
                <span className="whitespace-nowrap">
                  {view.encrypted.sharedWith}
                  {columns.compactMarks ? '' : ' shared'}
                </span>
              ) : null}
            </span>
          )}
          {view.deletable && (
            <span
              className="inline-flex shrink-0"
              style={{ color: '#4ade80' }}
              title="Deletable · Beta — deleting files on this drive frees their space for new uploads"
            >
              <Recycle size={12} aria-label="Deletable drive (Beta)" />
            </span>
          )}
          {view.website && (
            <span className="inline-flex shrink-0" style={{ color: 'rgb(var(--fg-muted))' }} title="Holds a website">
              <Globe size={12} aria-label="Holds a website" />
            </span>
          )}

          {/* What needs attention or can be acted on stays in words. */}
          {extra}
          {view.confirming && (
            <span
              className="text-[10px] px-2 py-0.5 rounded-full font-semibold uppercase tracking-widest animate-pulse shrink-0"
              style={{ backgroundColor: 'rgba(247,104,8,0.1)', color: 'rgb(var(--accent))' }}
            >
              Confirming…
            </span>
          )}
          {view.autoExtend && (
            <AutoExtendPill mark={view.autoExtend} onClick={onAutoExtend} compact={columns.compactMarks} />
          )}
        </div>
      </div>

      {/* Space */}
      {columns.space !== 'none' && (
        <div className="flex items-center gap-2 min-w-0 text-xs">
          {columns.space === 'full' && (
            <div
              className="w-12 h-1 rounded-full shrink-0 overflow-hidden"
              style={{ backgroundColor: 'rgb(var(--border))' }}
              aria-label={`${Math.round(usage.pct)}% used`}
              title={usage.barTitle}
            >
              <div className="h-1 rounded-full" style={{ width: `${usage.pct}%`, backgroundColor: usage.barColor }} />
            </div>
          )}
          <span className="truncate" style={{ color: usage.textColor }} title={usage.title ?? usage.text}>
            {usage.text}
          </span>
        </div>
      )}

      {/* Items */}
      {columns.items && (
        <span className="text-xs truncate" style={{ color: 'rgb(var(--fg-muted))' }} title={view.items.title}>
          {view.items.text}
        </span>
      )}

      {/* Last upload */}
      {columns.lastUpload && (
        <span className="text-xs truncate" style={{ color: 'rgb(var(--fg-muted))' }}>
          {view.lastUpload === null ? 'No uploads' : uploadDayLabel(view.lastUpload)}
        </span>
      )}

      {/* Expires in */}
      <span>{view.days && <DaysPill mark={view.days} onClick={onExtend} />}</span>

      <DriveActionsMenu
        onExtend={onExtend}
        onAutoExtend={onAutoExtend}
        onShare={onShare}
        onRename={() => setRenaming(true)}
        extendDisabled={view.confirming}
      />
    </div>
  )
}

// ── Column names that sort ───────────────────────────────────────────────────

export function SortButton<K extends string>({
  label,
  column,
  choice,
  onPick,
  className,
}: {
  label: string
  column: K
  choice: SortChoice<K>
  onPick: (column: K) => void
  className?: string
}) {
  const active = choice.key === column

  return (
    <button
      onClick={() => onPick(column)}
      className={`inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap transition-colors hover:text-[rgb(var(--fg))] ${
        active ? 'text-[rgb(var(--fg))]' : 'text-[rgb(var(--fg-muted))]'
      } ${className ?? ''}`}
      aria-label={`Sort by ${label}${active ? (choice.dir === 'asc' ? ', ascending' : ', descending') : ''}`}
      title={active ? 'Click to reverse the order' : `Sort by ${label.toLowerCase()}`}
    >
      {label}
      {active && (choice.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
    </button>
  )
}

export function DriveListHeader({
  choice,
  onPick,
}: {
  choice: SortChoice<DriveSortKey>
  onPick: (column: DriveSortKey) => void
}) {
  const columns = useContext(ColumnsContext)
  const cell = (label: string, column: DriveSortKey) => (
    <span className="min-w-0 flex items-center">
      <SortButton label={label} column={column} choice={choice} onPick={onPick} />
    </span>
  )

  return (
    <div
      className={`${ROW_GRID} h-8 border-b`}
      style={{ borderColor: 'rgb(var(--border))', gridTemplateColumns: columns.template }}
    >
      {cell('Name', 'name')}
      {columns.space !== 'none' && cell('Size', 'size')}
      {columns.items && cell('Items', 'items')}
      {columns.lastUpload && cell('Last upload', 'lastUpload')}
      {cell('Expires in', 'expires')}
      <span />
    </div>
  )
}

/** Column names over "Shared with me". */
export function SharedListHeader({
  choice,
  onPick,
}: {
  choice: SortChoice<SharedSortKey>
  onPick: (column: SharedSortKey) => void
}) {
  const columns = sharedColumns(useListWidth())
  const cell = (label: string, column: SharedSortKey) => (
    <span className="min-w-0 flex items-center">
      <SortButton label={label} column={column} choice={choice} onPick={onPick} />
    </span>
  )

  return (
    <div
      className={`${ROW_GRID} h-8 border-b`}
      style={{ borderColor: 'rgb(var(--border))', gridTemplateColumns: columns.template }}
    >
      {cell('Name', 'name')}
      {columns.size && cell('Size', 'size')}
      {columns.items && cell('Items', 'items')}
      {columns.from && cell('From', 'from')}
      {columns.added && cell('Added', 'added')}
      <span />
    </div>
  )
}

/**
 * Column names over the file list inside a drive. The widths repeat the file
 * rows': 24px icon, the size column, the 12.5rem status column (the upload
 * date, or a running transfer's bar), then the row's action buttons.
 */
export function FileListHeader({
  choice,
  onPick,
  actionsWidth,
}: {
  choice: SortChoice<FileSortKey>
  onPick: (column: FileSortKey) => void
  /** Width of the rows' action buttons, in px. */
  actionsWidth: number
}) {
  return (
    <div className="px-2 h-8 flex items-center gap-3 border-b" style={{ borderColor: 'rgb(var(--border))' }}>
      <span className="w-6 shrink-0" aria-hidden="true" />
      <span className="flex items-center flex-1 min-w-[7rem]">
        <SortButton label="Name" column="name" choice={choice} onPick={onPick} />
      </span>
      <span className="hidden sm:flex items-center justify-end w-[4.5rem] shrink-0">
        <SortButton label="Size" column="size" choice={choice} onPick={onPick} />
      </span>
      <span className="flex items-center justify-end w-[12.5rem] shrink min-w-0 overflow-hidden">
        <SortButton label="Uploaded" column="uploaded" choice={choice} onPick={onPick} />
      </span>
      <span className="shrink-0" style={{ width: actionsWidth }} aria-hidden="true" />
    </div>
  )
}

/** Width of a file row's action buttons (24px each, 2px apart; the ENS slot adds 70px). */
export function fileActionsWidth(encrypted: boolean, ensSlot = false): number {
  return (encrypted ? 50 : 102) + (ensSlot ? 70 : 0)
}

/** When a file was uploaded: the day, with the exact time on hover. */
export function UploadedCell({ at }: { at: number | null }) {
  return (
    <span
      className="text-xs shrink min-w-0 w-[12.5rem] text-right truncate tabular-nums"
      style={{ color: 'rgb(var(--fg-muted))' }}
      title={at === null ? undefined : new Date(at).toLocaleString()}
    >
      {uploadDayLabel(at)}
    </span>
  )
}
