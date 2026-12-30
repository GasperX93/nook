jest.mock('env-paths', () =>
  jest.fn().mockImplementation(() => ({
    data: 'test/data/logger-path-spec',
    config: 'test/data/logger-path-spec',
    cache: 'test/data/logger-path-spec',
    log: 'test/data/logger-path-spec',
    temp: 'test/data/logger-path-spec',
  })),
)

import { rmSync } from 'fs'
import { pathWithoutQuery } from '../src/logger'

afterAll(() => rmSync('test/data/logger-path-spec', { recursive: true, force: true }))

describe('the address written to the access log', () => {
  it('drops the API key the dashboard is opened with', () => {
    expect(pathWithoutQuery('/dashboard/?v=00000000-aaaa-bbbb-cccc-000000000000')).toBe('/dashboard/')
  })

  it('leaves an address without a query as it is', () => {
    expect(pathWithoutQuery('/reclaimable/abc/upload')).toBe('/reclaimable/abc/upload')
  })

  it('drops any other query too', () => {
    expect(pathWithoutQuery('/act/download/ab?publisher=1&history=2')).toBe('/act/download/ab')
  })

  it('is empty for a missing address', () => {
    expect(pathWithoutQuery(undefined)).toBe('')
  })
})
