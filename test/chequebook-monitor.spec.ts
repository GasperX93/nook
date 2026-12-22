jest.mock('env-paths', () =>
  jest.fn().mockImplementation(() => ({
    data: 'test/data/chequebook-monitor-spec',
    config: 'test/data/chequebook-monitor-spec',
    cache: 'test/data/chequebook-monitor-spec',
    log: 'test/data/chequebook-monitor-spec',
    temp: 'test/data/chequebook-monitor-spec',
  })),
)
jest.mock('../src/config', () => ({
  ...jest.requireActual('../src/config'),
  readConfigYaml: () => ({ password: 'pw' }),
}))
jest.mock('../src/notify', () => ({ createNotification: jest.fn() }))
jest.mock('../src/foreign-bee', () => ({ isOwnBee: jest.fn(async () => true) }))
jest.mock('../src/funding-monitor', () => ({ getMode: () => 'light' }))
jest.mock('../src/fetch-timeout', () => ({ fetchWithTimeout: jest.fn() }))

import { mkdirSync, rmSync } from 'fs'

import { checkAndFundChequebook } from '../src/chequebook-monitor'
import { fetchWithTimeout } from '../src/fetch-timeout'

const DATA = 'test/data/chequebook-monitor-spec'

function cleanUp() {
  rmSync(DATA, { recursive: true, force: true })
  mkdirSync(DATA, { recursive: true })
}

beforeEach(cleanUp)
afterAll(cleanUp)

/** A Bee with a low chequebook and a funded wallet. Deposits are counted, and slow. */
function lowChequebookBee(deposits: string[]) {
  ;(fetchWithTimeout as jest.Mock).mockImplementation(async (url: string, init?: { method?: string }) => {
    const path = url.replace('http://127.0.0.1:1633', '')

    if (path.startsWith('/chequebook/deposit') && init?.method === 'POST') {
      deposits.push(path)
      await new Promise(resolve => setTimeout(resolve, 20))

      return new Response(JSON.stringify({ transactionHash: '0x1' }), { status: 200 })
    }

    if (path === '/chequebook/balance') {
      return new Response(JSON.stringify({ totalBalance: '0', availableBalance: '0' }), { status: 200 })
    }

    if (path === '/wallet') {
      return new Response(JSON.stringify({ bzzBalance: '100000000000000000', nativeTokenBalance: '1' }), {
        status: 200,
      })
    }

    if (path === '/stamps') return new Response(JSON.stringify({ stamps: [] }), { status: 200 })

    return new Response('{}', { status: 404 })
  })
}

describe('chequebook monitor', () => {
  it('two checks at the same time make one deposit', async () => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    await Promise.all([checkAndFundChequebook(), checkAndFundChequebook()])

    expect(deposits).toHaveLength(1)
  })

  it('a later check runs again once the first has finished', async () => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    await checkAndFundChequebook()
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(2)
  })

  it('a failed check does not block the next one', async () => {
    ;(fetchWithTimeout as jest.Mock).mockRejectedValue(new Error('Bee is down'))
    await checkAndFundChequebook()

    const deposits: string[] = []

    lowChequebookBee(deposits)
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(1)
  })
})
