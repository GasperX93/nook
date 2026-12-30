import { describe, expect, it } from 'vitest'

import {
  DEFAULT_DRIVE_SORT,
  DRIVE_FIRST_DIR,
  DRIVE_SORT_KEYS,
  DRIVE_SORT_STORAGE,
  lastUploadOf,
  loadSort,
  nextSort,
  saveSort,
  sortDrives,
  sortFiles,
  sortShared,
  uploadDayLabel,
  type DriveSortRow,
  type SharedSortRow,
} from './list-sort'

function drive(id: string, over: Partial<DriveSortRow> = {}): DriveSortRow {
  return { id, name: id, sizeBytes: 100, items: 1, lastUpload: 1000, ttlSeconds: 1000, ...over }
}

const ids = (rows: { id: string }[]) => rows.map(r => r.id)

describe('sortDrives', () => {
  it('by name ignores case and reads numbers as numbers', () => {
    const rows = [drive('b', { name: 'backup 10' }), drive('a', { name: 'Backup 2' }), drive('c', { name: 'alpha' })]

    expect(ids(sortDrives(rows, { key: 'name', dir: 'asc' }))).toEqual(['c', 'a', 'b'])
    expect(ids(sortDrives(rows, { key: 'name', dir: 'desc' }))).toEqual(['b', 'a', 'c'])
  })

  it('last upload, newest first', () => {
    const rows = [drive('old', { lastUpload: 10 }), drive('new', { lastUpload: 30 }), drive('mid', { lastUpload: 20 })]

    expect(ids(sortDrives(rows, { key: 'lastUpload', dir: 'desc' }))).toEqual(['new', 'mid', 'old'])
  })

  it('a drive with no files goes last in both directions', () => {
    const rows = [drive('empty', { lastUpload: null }), drive('a', { lastUpload: 10 }), drive('b', { lastUpload: 20 })]

    expect(ids(sortDrives(rows, { key: 'lastUpload', dir: 'desc' }))).toEqual(['b', 'a', 'empty'])
    expect(ids(sortDrives(rows, { key: 'lastUpload', dir: 'asc' }))).toEqual(['a', 'b', 'empty'])
  })

  it('several empty drives keep name order among themselves', () => {
    const rows = [drive('z', { lastUpload: null }), drive('m', { lastUpload: null }), drive('a', { lastUpload: 5 })]

    expect(ids(sortDrives(rows, { key: 'lastUpload', dir: 'desc' }))).toEqual(['a', 'm', 'z'])
  })

  it('expires soonest first, unknown last', () => {
    const rows = [
      drive('long', { ttlSeconds: 900 }),
      drive('unknown', { ttlSeconds: null }),
      drive('soon', { ttlSeconds: 5 }),
    ]

    expect(ids(sortDrives(rows, { key: 'expires', dir: 'asc' }))).toEqual(['soon', 'long', 'unknown'])
  })

  it('equal values go by name', () => {
    const rows = [drive('b', { sizeBytes: 5 }), drive('a', { sizeBytes: 5 }), drive('c', { sizeBytes: 9 })]

    expect(ids(sortDrives(rows, { key: 'size', dir: 'desc' }))).toEqual(['c', 'a', 'b'])
  })

  it('does not change the list it is given', () => {
    const rows = [drive('b'), drive('a')]

    sortDrives(rows, { key: 'name', dir: 'asc' })
    expect(ids(rows)).toEqual(['b', 'a'])
  })
})

describe('sortFiles', () => {
  const files = [
    { id: '1', name: 'b.txt', sizeBytes: 10, uploaded: 300 },
    { id: '2', name: 'a.txt', sizeBytes: 30, uploaded: null },
    { id: '3', name: 'c.txt', sizeBytes: 20, uploaded: 100 },
  ]

  it('by upload date, undated last', () => {
    expect(ids(sortFiles(files, { key: 'uploaded', dir: 'desc' }))).toEqual(['1', '3', '2'])
  })

  it('by size and by name', () => {
    expect(ids(sortFiles(files, { key: 'size', dir: 'desc' }))).toEqual(['2', '3', '1'])
    expect(ids(sortFiles(files, { key: 'name', dir: 'asc' }))).toEqual(['2', '1', '3'])
  })
})

describe('nextSort', () => {
  it('the same column turns around', () => {
    expect(nextSort({ key: 'name', dir: 'asc' }, 'name', DRIVE_FIRST_DIR)).toEqual({ key: 'name', dir: 'desc' })
  })

  it('another column starts in its own first direction', () => {
    expect(nextSort({ key: 'name', dir: 'desc' }, 'expires', DRIVE_FIRST_DIR)).toEqual({ key: 'expires', dir: 'asc' })
    expect(nextSort({ key: 'name', dir: 'asc' }, 'size', DRIVE_FIRST_DIR)).toEqual({ key: 'size', dir: 'desc' })
  })
})

describe('lastUploadOf', () => {
  it('no files: no last upload, even with a fallback', () => {
    expect(lastUploadOf([], 500)).toBeNull()
  })

  it('the newest file date', () => {
    expect(lastUploadOf([10, 40, 20])).toBe(40)
  })

  it('a file without a date takes the fallback', () => {
    expect(lastUploadOf([undefined], 500)).toBe(500)
    expect(lastUploadOf([undefined, 900], 500)).toBe(900)
  })

  it('a file without a date and no fallback counts for nothing', () => {
    expect(lastUploadOf([undefined, null])).toBeNull()
  })
})

describe('the remembered choice', () => {
  function memory(initial?: string) {
    let value: string | null = initial ?? null

    return { getItem: () => value, setItem: (_: string, v: string) => void (value = v) }
  }

  it('round trip', () => {
    const storage = memory()

    saveSort(storage, DRIVE_SORT_STORAGE, { key: 'expires', dir: 'asc' })
    expect(loadSort(storage, DRIVE_SORT_STORAGE, DRIVE_SORT_KEYS, DEFAULT_DRIVE_SORT)).toEqual({
      key: 'expires',
      dir: 'asc',
    })
  })

  it('nothing stored, rubbish or an unknown column: the default', () => {
    for (const stored of [undefined, 'not json', '{"key":"colour","dir":"asc"}', '{"key":"name","dir":"up"}', '[]']) {
      expect(loadSort(memory(stored), DRIVE_SORT_STORAGE, DRIVE_SORT_KEYS, DEFAULT_DRIVE_SORT)).toEqual(
        DEFAULT_DRIVE_SORT,
      )
    }
  })

  it('storage that throws: the default, and saving does not throw', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }

    expect(loadSort(broken, DRIVE_SORT_STORAGE, DRIVE_SORT_KEYS, DEFAULT_DRIVE_SORT)).toEqual(DEFAULT_DRIVE_SORT)
    expect(() => saveSort(broken, DRIVE_SORT_STORAGE, DEFAULT_DRIVE_SORT)).not.toThrow()
  })
})

describe('uploadDayLabel', () => {
  const now = new Date(2026, 11, 28, 15, 0).getTime()

  it('today, yesterday, days ago, then the date', () => {
    expect(uploadDayLabel(new Date(2026, 11, 28, 0, 5).getTime(), now)).toBe('Today')
    expect(uploadDayLabel(new Date(2026, 11, 27, 23, 55).getTime(), now)).toBe('Yesterday')
    expect(uploadDayLabel(new Date(2026, 11, 20, 9, 0).getTime(), now)).toBe('8 days ago')
    expect(uploadDayLabel(new Date(2026, 9, 2, 9, 0).getTime(), now)).toBe('2 Oct 2026')
  })

  it('no date', () => {
    expect(uploadDayLabel(null, now)).toBe('—')
  })
})

function shared(id: string, over: Partial<SharedSortRow> = {}): SharedSortRow {
  return { id, name: id, sizeBytes: 100, items: 1, from: 'x', added: 1000, ...over }
}

describe('sortShared', () => {
  it('by added, newest first; a drive without a date goes last both ways', () => {
    const rows = [shared('a', { added: 1 }), shared('b', { added: null }), shared('c', { added: 3 })]

    expect(ids(sortShared(rows, { key: 'added', dir: 'desc' }))).toEqual(['c', 'a', 'b'])
    expect(ids(sortShared(rows, { key: 'added', dir: 'asc' }))).toEqual(['a', 'c', 'b'])
  })

  it('by who shared it, ignoring case, equal senders by name', () => {
    const rows = [shared('b', { from: 'martin' }), shared('a', { from: 'Martin' }), shared('c', { from: 'Ana' })]

    expect(ids(sortShared(rows, { key: 'from', dir: 'asc' }))).toEqual(['c', 'a', 'b'])
  })

  it('by size and by items; an unknown file list goes last', () => {
    const rows = [
      shared('a', { sizeBytes: 5, items: 9 }),
      shared('b', { sizeBytes: null, items: null }),
      shared('c', { sizeBytes: 50, items: 2 }),
    ]

    expect(ids(sortShared(rows, { key: 'size', dir: 'desc' }))).toEqual(['c', 'a', 'b'])
    expect(ids(sortShared(rows, { key: 'items', dir: 'desc' }))).toEqual(['a', 'c', 'b'])
  })

  it('by name, and does not change the list it was given', () => {
    const rows = [shared('b'), shared('a')]

    expect(ids(sortShared(rows, { key: 'name', dir: 'asc' }))).toEqual(['a', 'b'])
    expect(ids(rows)).toEqual(['b', 'a'])
  })
})
