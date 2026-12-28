/**
 * The three-dot menu of a drive. The same one on the drive list and inside a
 * drive, so the two places can never offer different actions.
 */
import { useEffect, useRef, useState } from 'react'
import { Clock, MoreVertical, Pencil, RefreshCw, Share2 } from 'lucide-react'

export interface DriveMenuActions {
  onExtend: () => void
  /** Left out when automatic extension isn't offered for this drive. */
  onAutoExtend?: () => void
  /** Encrypted drives that can be shared. */
  onShare?: () => void
  onRename: () => void
  /** The drive is bought but not usable yet: nothing to extend until the network confirms it. */
  extendDisabled?: boolean
}

export default function DriveActionsMenu({
  onExtend,
  onAutoExtend,
  onShare,
  onRename,
  extendDisabled = false,
}: DriveMenuActions) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // Close on a click anywhere else, and on Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }

    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)

    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const items = [
    { label: 'Extend drive…', icon: Clock, run: onExtend, disabled: extendDisabled },
    onAutoExtend ? { label: 'Auto-extend…', icon: RefreshCw, run: onAutoExtend, disabled: extendDisabled } : null,
    onShare ? { label: 'Share…', icon: Share2, run: onShare, disabled: false } : null,
    { label: 'Rename', icon: Pencil, run: onRename, disabled: false },
  ].filter((item): item is NonNullable<typeof item> => item !== null)

  return (
    <div ref={ref} className="relative shrink-0" onClick={e => e.stopPropagation()}>
      <button
        onClick={() => setOpen(v => !v)}
        className="w-7 h-7 flex items-center justify-center rounded-lg transition-colors hover:bg-white/5"
        style={{ color: 'rgb(var(--fg-muted))' }}
        aria-label="Drive menu"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <MoreVertical size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-8 z-20 w-40 rounded-lg border py-1"
          style={{ backgroundColor: 'rgb(var(--bg-surface))', borderColor: 'rgb(var(--border))' }}
        >
          {items.map(item => (
            <button
              key={item.label}
              role="menuitem"
              disabled={item.disabled}
              title={item.disabled ? 'Available once the network confirms this drive' : undefined}
              onClick={() => {
                setOpen(false)
                item.run()
              }}
              className="flex items-center gap-2 w-full px-3 py-2 text-xs transition-colors hover:bg-white/5 disabled:opacity-40 disabled:hover:bg-transparent"
              style={{ color: 'rgb(var(--fg))' }}
            >
              <item.icon size={13} style={{ color: 'rgb(var(--fg-muted))' }} />
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
