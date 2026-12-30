/**
 * Sorting for the drive list and for the file list inside a drive. Pure: the
 * components turn their own data (a normal drive, a deletable drive, an
 * upload record, a deletable file) into these rows first.
 */

export type SortDir = 'asc' | 'desc'

export type DriveSortKey = 'name' | 'size' | 'items' | 'lastUpload' | 'expires'
export type FileSortKey = 'name' | 'size' | 'uploaded'

export interface SortChoice<K extends string> {
  key: K
  dir: SortDir
}

/** The direction a first click on a column gives. */
export const DRIVE_FIRST_DIR: Record<DriveSortKey, SortDir> = {
  name: 'asc',
  size: 'desc',
  items: 'desc',
  lastUpload: 'desc',
  expires: 'asc',
}

export const FILE_FIRST_DIR: Record<FileSortKey, SortDir> = { name: 'asc', size: 'desc', uploaded: 'desc' }

export const DEFAULT_DRIVE_SORT: SortChoice<DriveSortKey> = { key: 'lastUpload', dir: 'desc' }
export const DEFAULT_FILE_SORT: SortChoice<FileSortKey> = { key: 'uploaded', dir: 'desc' }

export interface DriveSortRow {
  id: string
  name: string
  sizeBytes: number
  /** Files plus folders, counted the same way for every drive type. */
  items: number
  /** Newest file date (ms); null for a drive with no files. */
  lastUpload: number | null
  /** Seconds left; null when not known. */
  ttlSeconds: number | null
}

export type SharedSortKey = 'name' | 'size' | 'items' | 'from' | 'added'

export const SHARED_FIRST_DIR: Record<SharedSortKey, SortDir> = {
  name: 'asc',
  size: 'desc',
  items: 'desc',
  from: 'asc',
  added: 'desc',
}

export const DEFAULT_SHARED_SORT: SortChoice<SharedSortKey> = { key: 'added', dir: 'desc' }

/** A drive someone shared with you. Days left and usage are the owner's, so they are not here. */
export interface SharedSortRow {
  id: string
  name: string
  /** Sum of its files; null while the file list is not known. */
  sizeBytes: number | null
  /** Number of files; null while the file list is not known. */
  items: number | null
  /** Who shared it, as shown (a contact name or a short address). */
  from: string
  /** When it was added here (ms). */
  added: number | null
}

export interface FileSortRow {
  id: string
  name: string
  sizeBytes: number
  /** ms; null when the file has no date. */
  uploaded: number | null
}

/** A click on a column: the same one turns around, another starts in its own first direction. */
export function nextSort<K extends string>(
  current: SortChoice<K>,
  key: K,
  firstDir: Record<K, SortDir>,
): SortChoice<K> {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }

  return { key, dir: firstDir[key] }
}

function byName(a: { name: string; id: string }, b: { name: string; id: string }): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id)
}

/**
 * Rows by a value. A row without the value (null) goes last in BOTH
 * directions — an empty drive never jumps to the top. Equal values go by name.
 */
function sortByValue<T extends { name: string; id: string }>(
  rows: readonly T[],
  value: (row: T) => number | null,
  dir: SortDir,
): T[] {
  const sign = dir === 'asc' ? 1 : -1

  return [...rows].sort((a, b) => {
    const x = value(a)
    const y = value(b)

    if (x === null && y === null) return byName(a, b)

    if (x === null) return 1

    if (y === null) return -1

    return (x - y) * sign || byName(a, b)
  })
}

export function sortDrives<T extends DriveSortRow>(rows: readonly T[], choice: SortChoice<DriveSortKey>): T[] {
  switch (choice.key) {
    case 'name':
      return [...rows].sort((a, b) => byName(a, b) * (choice.dir === 'asc' ? 1 : -1))
    case 'size':
      return sortByValue(rows, r => r.sizeBytes, choice.dir)
    case 'items':
      return sortByValue(rows, r => r.items, choice.dir)
    case 'lastUpload':
      return sortByValue(rows, r => r.lastUpload, choice.dir)
    case 'expires':
      return sortByValue(rows, r => r.ttlSeconds, choice.dir)
    default:
      return [...rows]
  }
}

export function sortFiles<T extends FileSortRow>(rows: readonly T[], choice: SortChoice<FileSortKey>): T[] {
  switch (choice.key) {
    case 'name':
      return [...rows].sort((a, b) => byName(a, b) * (choice.dir === 'asc' ? 1 : -1))
    case 'size':
      return sortByValue(rows, r => r.sizeBytes, choice.dir)
    case 'uploaded':
      return sortByValue(rows, r => r.uploaded, choice.dir)
    default:
      return [...rows]
  }
}

export function sortShared<T extends SharedSortRow>(rows: readonly T[], choice: SortChoice<SharedSortKey>): T[] {
  const sign = choice.dir === 'asc' ? 1 : -1

  switch (choice.key) {
    case 'name':
      return [...rows].sort((a, b) => byName(a, b) * sign)
    case 'from':
      return [...rows].sort(
        (a, b) =>
          a.from.localeCompare(b.from, undefined, { sensitivity: 'base', numeric: true }) * sign || byName(a, b),
      )
    case 'size':
      return sortByValue(rows, r => r.sizeBytes, choice.dir)
    case 'items':
      return sortByValue(rows, r => r.items, choice.dir)
    case 'added':
      return sortByValue(rows, r => r.added, choice.dir)
    default:
      return [...rows]
  }
}

/**
 * Newest file date of a drive. Only file dates count: a drive with no files
 * has no last upload, whatever its type. `fallback` stands in for a file that
 * has no date of its own (older deletable files), never for an empty drive.
 */
export function lastUploadOf(fileDates: readonly (number | undefined | null)[], fallback?: number): number | null {
  let newest: number | null = null

  for (const date of fileDates) {
    const value = typeof date === 'number' && date > 0 ? date : fallback

    if (typeof value === 'number' && Number.isFinite(value) && (newest === null || value > newest)) newest = value
  }

  return newest
}

// ── The remembered choice ────────────────────────────────────────────────────

export const DRIVE_SORT_STORAGE = 'nook.driveSort.v1'
export const FILE_SORT_STORAGE = 'nook.fileSort.v1'
export const SHARED_SORT_STORAGE = 'nook.sharedSort.v1'
export const SHARED_FILE_SORT_STORAGE = 'nook.sharedFileSort.v1'

type ReadStorage = Pick<Storage, 'getItem'>
type WriteStorage = Pick<Storage, 'setItem'>

export function loadSort<K extends string>(
  storage: ReadStorage | undefined,
  storageKey: string,
  keys: readonly K[],
  fallback: SortChoice<K>,
): SortChoice<K> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(storageKey) ?? 'null')

    if (parsed && typeof parsed === 'object') {
      const { key, dir } = parsed as { key?: unknown; dir?: unknown }

      if (keys.includes(key as K) && (dir === 'asc' || dir === 'desc')) return { key: key as K, dir }
    }
  } catch {
    // unreadable or blocked storage — the default order
  }

  return fallback
}

export function saveSort<K extends string>(
  storage: WriteStorage | undefined,
  storageKey: string,
  choice: SortChoice<K>,
): void {
  try {
    storage?.setItem(storageKey, JSON.stringify(choice))
  } catch {
    // storage unavailable — the choice lasts for this page only
  }
}

export const DRIVE_SORT_KEYS: readonly DriveSortKey[] = ['name', 'size', 'items', 'lastUpload', 'expires']
export const FILE_SORT_KEYS: readonly FileSortKey[] = ['name', 'size', 'uploaded']
export const SHARED_SORT_KEYS: readonly SharedSortKey[] = ['name', 'size', 'items', 'from', 'added']
/** A shared file carries a name and a size, no upload date. */
export const SHARED_FILE_SORT_KEYS: readonly FileSortKey[] = ['name', 'size']
export const DEFAULT_SHARED_FILE_SORT: SortChoice<FileSortKey> = { key: 'name', dir: 'asc' }

// ── Dates as shown in the lists ──────────────────────────────────────────────

const DAY_MS = 86_400_000

function startOfDay(ms: number): number {
  const d = new Date(ms)

  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** "Today", "Yesterday", "5 days ago", then the date. */
export function uploadDayLabel(ms: number | null, now = Date.now()): string {
  if (ms === null) return '—'
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS)

  if (days <= 0) return 'Today'

  if (days === 1) return 'Yesterday'

  if (days < 30) return `${days} days ago`

  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}
