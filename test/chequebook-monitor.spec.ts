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

import {
  checkAndFundChequebook,
  DEPOSIT_COOLDOWN_MS,
  MANUAL_WITHDRAW_PAUSE_MS,
  pauseChequebookRefill,
  resetChequebookMonitorForTests,
} from '../src/chequebook-monitor'
import { fetchWithTimeout } from '../src/fetch-timeout'
import { isOwnBee } from '../src/foreign-bee'

const DATA = 'test/data/chequebook-monitor-spec'

function cleanUp() {
  rmSync(DATA, { recursive: true, force: true })
  mkdirSync(DATA, { recursive: true })
}

beforeEach(() => {
  cleanUp()
  resetChequebookMonitorForTests()
  jest.restoreAllMocks()
})
afterAll(cleanUp)

/** Move the clock; the monitor reads Date.now(). */
function atTime(ms: number) {
  jest.spyOn(Date, 'now').mockReturnValue(ms)
}

const T0 = 1_800_000_000_000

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
  it('no refill right after a withdrawal by hand, one again once the pause is over', async () => {
    const deposits: string[] = []
    lowChequebookBee(deposits)

    atTime(T0)
    pauseChequebookRefill()
    await checkAndFundChequebook()
    atTime(T0 + MANUAL_WITHDRAW_PAUSE_MS - 1)
    await checkAndFundChequebook()
    expect(deposits).toHaveLength(0)

    atTime(T0 + MANUAL_WITHDRAW_PAUSE_MS)
    await checkAndFundChequebook()
    expect(deposits).toHaveLength(1)
  })

  it('a withdrawal that starts while a check is under way still stops its deposit', async () => {
    const deposits: string[] = []
    lowChequebookBee(deposits)
    atTime(T0)
    // isOwnBee is the last thing read before the deposit.
    ;(isOwnBee as jest.Mock).mockImplementationOnce(async () => {
      pauseChequebookRefill()

      return true
    })
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(0)
  })

  it('two checks at the same time make one deposit', async () => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    await Promise.all([checkAndFundChequebook(), checkAndFundChequebook()])

    expect(deposits).toHaveLength(1)
  })

  // Bee answers a deposit as soon as the transaction is SENT. Until it is
  // mined the chequebook still reads low, and the next check deposited again.
  it('after a deposit, the next checks wait for it instead of depositing again', async () => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    atTime(T0)
    await checkAndFundChequebook()
    atTime(T0 + 60_000)
    await checkAndFundChequebook()
    atTime(T0 + DEPOSIT_COOLDOWN_MS - 1)
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(1)

    atTime(T0 + DEPOSIT_COOLDOWN_MS)
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(2)
  })

  it.each([
    ['no answer', async () => Promise.reject(new Error('The operation was aborted due to timeout'))],
    ['a 500', async () => new Response('{}', { status: 500 })],
  ])('a deposit that got %s is not repeated right away: it may still go through', async (_name, answer) => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    const working = (fetchWithTimeout as jest.Mock).getMockImplementation() as (...args: unknown[]) => unknown

    ;(fetchWithTimeout as jest.Mock).mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.includes('/chequebook/deposit')) {
        deposits.push(url)

        return answer()
      }

      return working(url, init)
    })

    atTime(T0)
    await checkAndFundChequebook()
    atTime(T0 + 60_000)
    await checkAndFundChequebook()

    expect(deposits).toHaveLength(1)
  })

  it('a deposit Bee refused outright (400) can be tried again at the next check', async () => {
    const deposits: string[] = []

    lowChequebookBee(deposits)
    const working = (fetchWithTimeout as jest.Mock).getMockImplementation() as (...args: unknown[]) => unknown

    ;(fetchWithTimeout as jest.Mock).mockImplementation(async (url: string, init?: { method?: string }) => {
      if (url.includes('/chequebook/deposit')) {
        deposits.push(url)

        return new Response('{"message":"insufficient funds"}', { status: 400 })
      }

      return working(url, init)
    })

    atTime(T0)
    await checkAndFundChequebook()
    atTime(T0 + 60_000)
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
