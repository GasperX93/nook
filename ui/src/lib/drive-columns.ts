/**
 * Which columns the drive list shows, by the width the LIST has — not the
 * window: the sidebar takes a varying share of it, so a window breakpoint
 * kept columns the list had no room for and squeezed the name to nothing.
 *
 * The name always keeps room; the other columns give way in a fixed order:
 * last upload, items, the usage bar, then the used-space text.
 */

export interface DriveColumns {
  /** `full`: bar and text. `text`: the text alone. `none`: hidden. */
  space: 'full' | 'text' | 'none'
  items: boolean
  lastUpload: boolean
  /** Marks after the name shrink to their icons. */
  compactMarks: boolean
  /** CSS grid-template-columns for the header and every row. */
  template: string
}

export const ALL_COLUMNS_FROM = 880
export const ITEMS_FROM = 740
export const SPACE_BAR_FROM = 620
export const SPACE_TEXT_FROM = 500

export function driveColumns(width: number | null): DriveColumns {
  // Not measured yet (first paint): everything, as on a wide window.
  const w = width ?? Number.POSITIVE_INFINITY
  const space = w >= SPACE_BAR_FROM ? 'full' : w >= SPACE_TEXT_FROM ? 'text' : 'none'
  const items = w >= ITEMS_FROM
  const lastUpload = w >= ALL_COLUMNS_FROM
  const parts = ['minmax(0, 1fr)']

  if (space === 'full') parts.push('12rem')

  if (space === 'text') parts.push('9rem')

  if (items) parts.push('5rem')

  if (lastUpload) parts.push('7.5rem')
  // 6rem: room for the "Extending…" pill.
  parts.push('6rem', '1.75rem')

  return { space, items, lastUpload, compactMarks: w < SPACE_BAR_FROM, template: parts.join(' ') }
}

// ── "Shared with me" ─────────────────────────────────────────────────────────

export interface SharedColumns {
  size: boolean
  items: boolean
  from: boolean
  added: boolean
  template: string
}

export const SHARED_ALL_FROM = 800
export const SHARED_ITEMS_FROM = 660
export const SHARED_SIZE_FROM = 560
export const SHARED_FROM_FROM = 440

/** Same rule as the drive list. The columns give way in this order: added, items, size, from. */
export function sharedColumns(width: number | null): SharedColumns {
  const w = width ?? Number.POSITIVE_INFINITY
  const added = w >= SHARED_ALL_FROM
  const items = w >= SHARED_ITEMS_FROM
  const size = w >= SHARED_SIZE_FROM
  const from = w >= SHARED_FROM_FROM
  const parts = ['minmax(0, 1fr)']

  if (size) parts.push('5.5rem')

  if (items) parts.push('5rem')

  if (from) parts.push('10rem')

  if (added) parts.push('7.5rem')
  parts.push('3.5rem')

  return { size, items, from, added, template: parts.join(' ') }
}
