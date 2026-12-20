import { Bee } from '@ethersphere/bee-js'
import { ethers } from 'ethers'

import { writeFeedUpdate } from '../src/feed-update'

// The permanent address of a feed is saved on upload records, shown in the
// website publisher and written to ENS. These tests run the REAL bee-js
// against a fake Bee, so a change in what bee-js hands back (as in 14.0.0,
// where createManifest started answering with an object) fails here.

const KEY = '11'.repeat(32)
const OWNER = new ethers.Wallet(KEY).address.slice(2).toLowerCase()
const TOPIC = 'aa'.repeat(32)
const CONTENT = 'bb'.repeat(32)
const STAMP = 'cc'.repeat(32)
const MANIFEST = 'dd'.repeat(32)

interface Call {
  method: string
  path: string
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/** A Bee with an empty feed. `manifestAnswer` is what POST /feeds answers. */
function fakeBee(manifestAnswer: unknown): Call[] {
  const calls: Call[] = []

  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()

    calls.push({ method, path: url.pathname })

    if (method === 'GET' && url.pathname.startsWith('/feeds/')) {
      return json({ code: 404, message: 'feed not found' }, 404)
    }

    if (method === 'POST' && url.pathname.startsWith('/soc/')) {
      return json({ reference: 'ee'.repeat(32) }, 201)
    }

    if (method === 'POST' && url.pathname.startsWith('/feeds/')) {
      return json(manifestAnswer, 201)
    }

    return json({ code: 404, message: `unexpected ${method} ${url.pathname}` }, 404)
  }) as typeof fetch

  return calls
}

const realFetch = global.fetch

afterEach(() => {
  global.fetch = realFetch
})

describe('writeFeedUpdate', () => {
  it('returns the permanent address as 64 hex characters', async () => {
    fakeBee({ reference: MANIFEST })

    const address = await writeFeedUpdate(new Bee('http://127.0.0.1:1633'), KEY, TOPIC, CONTENT, STAMP)

    expect(address).toBe(MANIFEST)
  })

  it('writes the update before it asks for the address, both for this owner and topic', async () => {
    const calls = fakeBee({ reference: MANIFEST })

    await writeFeedUpdate(new Bee('http://127.0.0.1:1633'), KEY, TOPIC, CONTENT, STAMP)

    const writes = calls.filter(c => c.method === 'POST')

    expect(writes).toHaveLength(2)
    expect(writes[0].path.toLowerCase()).toMatch(new RegExp(`^/soc/${OWNER}/[0-9a-f]{64}$`))
    expect(writes[1].path.toLowerCase()).toBe(`/feeds/${OWNER}/${TOPIC}`)
  })

  it('fails when Bee does not answer with an address', async () => {
    fakeBee({ reference: 'not-an-address' })

    await expect(writeFeedUpdate(new Bee('http://127.0.0.1:1633'), KEY, TOPIC, CONTENT, STAMP)).rejects.toThrow()
  })
})
