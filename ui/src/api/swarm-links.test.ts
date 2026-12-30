import { describe, expect, it, vi } from 'vitest'

vi.mock('../store/app', () => ({ useAppStore: { getState: () => ({ apiKey: '' }) } }))
vi.mock('./client', () => ({ api: {} }))

import { swarmContentBase, swarmContentUrl } from './bee'

const REF = 'ab'.repeat(32)

describe('links to Swarm content', () => {
  it('use Bee’s own address in the packaged app', () => {
    expect(swarmContentUrl(REF, 'http://localhost:1633')).toBe(`http://localhost:1633/bzz/${REF}/`)
  })

  // In development the API base is the relative /bee-api: right for calls,
  // wrong for a link (it would open on the dashboard's own origin).
  it('never point at the dashboard’s own origin', () => {
    expect(swarmContentBase('/bee-api')).toBe('http://localhost:1633')
    expect(swarmContentUrl(REF, '/bee-api')).toBe(`http://localhost:1633/bzz/${REF}/`)
  })

  it('keep a custom absolute address, without a doubled slash', () => {
    expect(swarmContentUrl(REF, 'http://127.0.0.1:1633/')).toBe(`http://127.0.0.1:1633/bzz/${REF}/`)
  })
})
