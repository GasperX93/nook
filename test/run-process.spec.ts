jest.mock('../src/electron', () => ({ rebuildElectronTray: jest.fn() }))
jest.mock('../src/foreign-bee', () => ({ mayLaunchBee: jest.fn() }))
jest.mock('../src/path', () => ({
  checkPath: jest.fn(() => true),
  getPath: jest.fn((p: string) => `test/data/run-process-spec/${p}`),
  getLogPath: jest.fn((p: string) => `test/data/run-process-spec/${p}`),
}))
jest.mock('../src/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), error: jest.fn() } }))

import { mkdirSync, rmSync } from 'fs'

import { runProcess } from '../src/launcher'

const DATA = 'test/data/run-process-spec'

// Unix shell scripts stand in for Bee; Windows has no SIGINT to trap.
const unix = process.platform === 'win32' ? describe.skip : describe

beforeAll(() => mkdirSync(DATA, { recursive: true }))
// The log writer closes without being awaited: retry while it lets go of its files.
afterAll(() => rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

/** Resolves with how the promise ended and how long after `from` that was. */
async function outcome(run: Promise<void>, from: () => number) {
  try {
    await run

    return { ended: 'resolved', after: Date.now() - from() }
  } catch (error) {
    return { ended: 'rejected', after: Date.now() - from(), error }
  }
}

unix('runProcess — stopping waits for the exit', () => {
  it('a stop is reported only once the process has exited', async () => {
    const abort = new AbortController()
    let abortedAt = 0
    // Like Bee: on the interrupt it takes a while to shut down, then exits.
    const run = runProcess('sh', ['-c', 'trap "sleep 0.5; exit 0" INT; while :; do sleep 0.05; done'], abort)

    setTimeout(() => {
      abortedAt = Date.now()
      abort.abort()
    }, 200)
    const result = await outcome(run, () => abortedAt)

    expect(result.ended).toBe('resolved')
    expect(result.after).toBeGreaterThanOrEqual(450)
  })

  it('a stop that was asked for is not an error, whatever the exit code', async () => {
    const abort = new AbortController()
    const run = runProcess('sh', ['-c', 'trap "exit 3" INT; while :; do sleep 0.05; done'], abort)

    setTimeout(() => abort.abort(), 200)

    expect((await outcome(run, () => 0)).ended).toBe('resolved')
  })

  it('a process that ignores the interrupt is killed after the grace time', async () => {
    const abort = new AbortController()
    let abortedAt = 0
    const run = runProcess('sh', ['-c', 'trap "" INT; while :; do sleep 0.05; done'], abort, 400)

    setTimeout(() => {
      abortedAt = Date.now()
      abort.abort()
    }, 200)
    const result = await outcome(run, () => abortedAt)

    expect(result.ended).toBe('resolved')
    expect(result.after).toBeGreaterThanOrEqual(350)
    expect(result.after).toBeLessThan(3000)
  })

  it('an exit on its own: code 0 resolves, any other code rejects', async () => {
    expect((await outcome(runProcess('sh', ['-c', 'exit 0'], new AbortController()), () => 0)).ended).toBe('resolved')

    const failed = await outcome(runProcess('sh', ['-c', 'exit 7'], new AbortController()), () => 0)

    expect(failed.ended).toBe('rejected')
    expect(String(failed.error)).toContain('7')
  })

  it('a binary that is not there rejects instead of waiting forever', async () => {
    const result = await outcome(runProcess(`${DATA}/no-such-binary`, [], new AbortController()), () => 0)

    expect(result.ended).toBe('rejected')
  })

  it('aborted before it started: stops at once', async () => {
    const abort = new AbortController()

    abort.abort()
    const result = await outcome(runProcess('sh', ['-c', 'while :; do sleep 0.05; done'], abort), () => Date.now())

    expect(result.ended).toBe('resolved')
  })
})
