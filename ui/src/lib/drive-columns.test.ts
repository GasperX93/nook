import { describe, expect, it } from 'vitest'

import { driveColumns } from './drive-columns'

describe('driveColumns', () => {
  it('a wide list shows everything', () => {
    expect(driveColumns(1000)).toMatchObject({ space: 'full', items: true, lastUpload: true, compactMarks: false })
  })

  it('not measured yet: everything', () => {
    expect(driveColumns(null).lastUpload).toBe(true)
  })

  it('columns give way in order: last upload, items, the bar, the space text', () => {
    expect(driveColumns(800)).toMatchObject({ space: 'full', items: true, lastUpload: false })
    expect(driveColumns(700)).toMatchObject({ space: 'full', items: false, lastUpload: false })
    expect(driveColumns(560)).toMatchObject({ space: 'text', items: false, compactMarks: true })
    expect(driveColumns(400)).toMatchObject({ space: 'none', items: false, compactMarks: true })
  })

  it('the name column is always there and takes what is left', () => {
    for (const width of [1200, 800, 700, 560, 400, 200]) {
      expect(driveColumns(width).template.startsWith('minmax(0, 1fr)')).toBe(true)
    }
  })

  // The fixed columns, the gaps between them and the row padding must leave
  // the name at least 150 px at the narrowest width each layout is used at.
  it('leaves room for the name at every step', () => {
    const REM = 16
    const fixed = (template: string) => {
      const cols = template.split(' ').filter(p => p.endsWith('rem'))

      return cols.reduce((sum, p) => sum + Number.parseFloat(p) * REM, 0) + cols.length * 16 + 32
    }

    for (const width of [880, 740, 620, 500]) {
      expect(width - fixed(driveColumns(width).template)).toBeGreaterThanOrEqual(150)
    }
  })
})
