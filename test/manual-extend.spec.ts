import {
  EXTEND_PENDING_MESSAGE,
  ManualExtendDeps,
  NOT_ENOUGH_MESSAGE,
  runManualExtend,
  SIZE_CHANGE_REFUSED_MESSAGE,
} from '../src/manual-extend'

const BATCH = 'ab'.repeat(32)

type Answer = Response | Error

interface Bee {
  calls: string[]
  recorded: { batchId: string; label?: string; amountPlur: string }[]
  deps: ManualExtendDeps
}

/** A Bee that knows one drive at depth 20 named "Photos". `answers` overrides by path prefix. */
function bee(answers: Record<string, () => Answer> = {}, opts: { reclaimable?: boolean; own?: boolean } = {}): Bee {
  const calls: string[] = []
  const recorded: Bee['recorded'] = []
  const defaults: Record<string, () => Answer> = {
    '/batches/': () => new Response(JSON.stringify({ batchID: BATCH, depth: 20, batchTTL: 1000 })),
    '/stamps/topup/': () => new Response(JSON.stringify({ batchID: BATCH })),
    '/stamps/dilute/': () => new Response(JSON.stringify({ batchID: BATCH })),
    '/stamps/': () => new Response(JSON.stringify({ batchID: BATCH, depth: 20, label: 'Photos' })),
  }

  return {
    calls,
    recorded,
    deps: {
      beeFetch: async (path, init) => {
        calls.push(`${init?.method ?? 'GET'} ${path}`)
        const all = { ...defaults, ...answers }
        // Longest prefix first: /stamps/topup/ before /stamps/.
        const key = Object.keys(all)
          .sort((a, b) => b.length - a.length)
          .find(prefix => path.startsWith(prefix))
        const answer = key ? all[key]() : new Response('{}', { status: 404 })

        if (answer instanceof Error) throw answer

        return answer
      },
      isReclaimable: () => Boolean(opts.reclaimable),
      isForeignBee: () => opts.own === false,
      recordTopup: record => recorded.push(record),
      log: () => undefined,
    },
  }
}

const paid = (b: Bee) => b.calls.filter(call => call.startsWith('PATCH /stamps/topup/'))
const resized = (b: Bee) => b.calls.filter(call => call.startsWith('PATCH /stamps/dilute/'))

describe('manual extend', () => {
  it('adds time: one payment, on record with the drive’s name and the exact cost', async () => {
    const b = bee()
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer).toEqual({ status: 200, body: { batchID: BATCH, extended: true, resized: null } })
    expect(paid(b)).toEqual([`PATCH /stamps/topup/${BATCH}/1000`])
    expect(resized(b)).toEqual([])
    // amount × 2^20, the size the chain has
    expect(b.recorded).toEqual([{ batchId: BATCH, label: 'Photos', amountPlur: String(1000 * 2 ** 20) }])
  })

  it('adds space: pays first, then changes the size', async () => {
    const b = bee()
    const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

    expect(answer.body).toMatchObject({ extended: true, resized: 'done' })
    const writes = b.calls.filter(call => call.startsWith('PATCH'))

    expect(writes).toEqual([`PATCH /stamps/topup/${BATCH}/4000`, `PATCH /stamps/dilute/${BATCH}/22`])
    // Charged at the size the drive had when the payment was made.
    expect(b.recorded[0].amountPlur).toBe(String(4000 * 2 ** 20))
  })

  it('refuses a size change on a deletable drive before anything is paid', async () => {
    const b = bee({}, { reclaimable: true })
    const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

    expect(answer).toEqual({ status: 409, body: { message: SIZE_CHANGE_REFUSED_MESSAGE } })
    expect(b.calls).toEqual([])
    expect(b.recorded).toEqual([])
  })

  it('still adds time to a deletable drive', async () => {
    const b = bee({}, { reclaimable: true })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer.status).toBe(200)
    expect(paid(b)).toHaveLength(1)
  })

  it.each([
    [{ batchId: 'nope', amount: '1' }],
    [{ batchId: `../${'a'.repeat(61)}`, amount: '1' }],
    [{ batchId: BATCH, amount: '0' }],
    [{ batchId: BATCH, amount: '-1' }],
    [{ batchId: BATCH, amount: '1.5' }],
    [{ batchId: BATCH, amount: 1000 }],
    [{ batchId: BATCH, amount: '1000/../../x' }],
    [{ batchId: BATCH, amount: '1', depth: 21.5 }],
    [{ batchId: BATCH, amount: '1', depth: '22' }],
    [{ batchId: BATCH, amount: '1', depth: 300 }],
    [null],
  ])('refuses %j without asking Bee anything', async body => {
    const b = bee()
    const answer = await runManualExtend(body, b.deps)

    expect(answer.status).toBe(400)
    expect(b.calls).toEqual([])
  })

  it('refuses a size the drive already has', async () => {
    const b = bee()
    const answer = await runManualExtend({ batchId: BATCH, amount: '1', depth: 20 }, b.deps)

    expect(answer.status).toBe(400)
    expect(paid(b)).toEqual([])
  })

  it('pays nothing when another node holds Nook’s ports', async () => {
    const b = bee({}, { own: false })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer.status).toBe(503)
    expect(b.calls).toEqual([])
  })

  it('pays nothing when the drive’s size on the network can’t be read', async () => {
    const b = bee({ '/batches/': () => new Response('{}', { status: 503 }) })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer.status).toBe(503)
    expect(paid(b)).toEqual([])

    const gone = bee({ '/batches/': () => new Response('{}', { status: 404 }) })

    expect((await runManualExtend({ batchId: BATCH, amount: '1000' }, gone.deps)).status).toBe(404)
    expect(paid(gone)).toEqual([])
  })

  it('a drive without a readable name is still extended', async () => {
    const b = bee({ '/stamps/': () => new Error('busy') })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer.status).toBe(200)
    expect(b.recorded).toEqual([{ batchId: BATCH, label: undefined, amountPlur: String(1000 * 2 ** 20) }])
  })

  // Bee 2.8.4+: stops waiting after 120 s. The payment is still out.
  it('passes on "still being confirmed" (504) as it is, records nothing, changes no size', async () => {
    const b = bee({ '/stamps/topup/': () => new Response('{"code":504,"message":"timeout"}', { status: 504 }) })
    const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

    expect(answer).toEqual({ status: 504, body: { message: EXTEND_PENDING_MESSAGE, pending: true } })
    expect(b.recorded).toEqual([])
    expect(resized(b)).toEqual([])
  })

  it('a 500 on the payment is not called a failure: it may still go through', async () => {
    const b = bee({ '/stamps/topup/': () => new Response('{"code":500,"message":"boom"}', { status: 500 }) })
    const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

    expect(answer.status).toBe(500)
    expect(answer.body.pending).toBe(true)
    expect(String(answer.body.message)).toMatch(/may still go through/)
    expect(b.recorded).toEqual([])
    expect(resized(b)).toEqual([])
  })

  it('a payment with no answer at all is "still being confirmed" too', async () => {
    const b = bee({ '/stamps/topup/': () => new Error('The operation was aborted') })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000' }, b.deps)

    expect(answer).toEqual({ status: 504, body: { message: EXTEND_PENDING_MESSAGE, pending: true } })
    expect(b.recorded).toEqual([])
  })

  it('passes on "not enough xBZZ" (402), and any other refusal with Bee’s words', async () => {
    const b = bee({
      '/stamps/topup/': () => new Response('{"code":402,"message":"out of funds"}', { status: 402 }),
    })
    const answer = await runManualExtend({ batchId: BATCH, amount: '1000', depth: 21 }, b.deps)

    expect(answer).toEqual({ status: 402, body: { message: NOT_ENOUGH_MESSAGE } })
    expect(b.recorded).toEqual([])
    expect(resized(b)).toEqual([])

    const other = bee({
      '/stamps/topup/': () => new Response('{"code":400,"message":"invalid batch"}', { status: 400 }),
    })

    expect(await runManualExtend({ batchId: BATCH, amount: '1000' }, other.deps)).toEqual({
      status: 400,
      body: { message: 'invalid batch' },
    })
    expect(other.recorded).toEqual([])
  })

  // The case that used to invite a second payment: paid, then an error shown.
  it('when only the size change is refused, says the payment went through and has it on record', async () => {
    const b = bee({
      '/stamps/dilute/': () => new Response('{"code":400,"message":"cannot dilute batch"}', { status: 400 }),
    })
    const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ extended: true, resized: 'failed' })
    expect(String(answer.body.message)).toMatch(/payment went through/)
    expect(b.recorded).toHaveLength(1)
  })

  // A 500 too: Bee answers it for errors it has no name for, also after sending.
  it('a size change with no clear answer is reported as still being confirmed, payment on record', async () => {
    for (const answerFor of [
      () => new Response('{}', { status: 504 }),
      () => new Response('{"code":500,"message":"boom"}', { status: 500 }),
      () => new Error('aborted'),
    ]) {
      const b = bee({ '/stamps/dilute/': answerFor })
      const answer = await runManualExtend({ batchId: BATCH, amount: '4000', depth: 22 }, b.deps)

      expect(answer.status).toBe(200)
      expect(answer.body).toMatchObject({ extended: true, resized: 'pending' })
      expect(b.recorded).toHaveLength(1)
    }
  })
})
