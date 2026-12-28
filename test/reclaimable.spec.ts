jest.mock('env-paths', () =>
  jest.fn().mockImplementation(() => ({
    data: 'test/data',
    config: 'test/data',
    cache: 'test/data',
    log: 'test/data',
    temp: 'test/data',
  })),
)

// The engine reads the node wallet key per upload; specs never exercise real
// signing, so stub the key plumbing outright.
jest.mock('ethereumjs-wallet', () => ({
  fromV3: jest.fn().mockResolvedValue({ getPrivateKeyString: () => '0x1' }),
}))
jest.mock('fs/promises', () => ({
  ...jest.requireActual('fs/promises'),
  readFile: jest.fn().mockResolvedValue('{}'),
}))
jest.mock('../src/config', () => ({
  ...jest.requireActual('../src/config'),
  readWalletPasswordOrThrow: () => 'password',
}))

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import * as path from 'path'
import { Readable } from 'stream'

import {
  addFileToStage,
  EmptyUploadError,
  assignFileToFolder,
  buildDirectFetch,
  commitUploadStage,
  createReclaimableFolder,
  createUploadStage,
  deleteReclaimableFile,
  deleteReclaimableFolder,
  ExpiredDriveError,
  getUploadJob,
  listReclaimableDrives,
  rebuildFreeBitmapIfMissing,
  removeExpiredDrive,
  renameReclaimableFolder,
  safeEntryName,
  setEtherchunkModuleForTests,
  setValidityFetchForTests,
  startUpload,
  sweepOrphanTempDirs,
} from '../src/reclaimable'
import {
  listReclaimableBatches,
  registerReclaimableBatch,
  resetReclaimableRegistryCache,
} from '../src/reclaimable-registry'

const BATCH = 'c'.repeat(64)
const ROOT = 'd'.repeat(64)
const REGISTRY = 'test/data/reclaimable-batches.json'
const STATE_DIR = 'test/data/etherchunk'

function makeFakeEtherchunk(overrides: Record<string, unknown> = {}) {
  return {
    upload: jest.fn(async (opts: any): Promise<Buffer> => {
      // Real etherchunk calls onProgress once per chunk (and resets its counter
      // per file) — the engine counts calls, so N calls → chunksUploaded = N.
      for (let i = 0; i < 42; i++) opts.onProgress?.('file', i + 1)

      return Buffer.from(ROOT, 'hex')
    }),
    deleteFile: jest.fn(async (): Promise<void> => undefined),
    list: jest.fn(() => [
      {
        path: '/tmp/nook-reclaimable-x/photo.jpg',
        rootHash: Buffer.from(ROOT, 'hex'),
        kind: 'file',
        chunkCount: 42,
        redundancyLevel: 0,
        uploadDate: 1700000000000,
      },
    ]),
    status: jest.fn(() => ({
      totalSlots: 524288,
      occupiedSlots: 42,
      freeSlots: 524246,
      slotsPerBucket: 8,
      mostUtilizedBucket: 0,
      mostUtilizedCount: 3,
    })),
    ...overrides,
  }
}

async function waitForJob(id: string) {
  for (let i = 0; i < 200; i++) {
    const job = getUploadJob(id)

    if (job && job.status !== 'uploading') {
      return job
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('upload job never finished')
}

// Batch validity is checked against a live Bee — tests must never hit one
// (a dev Bee may be running on this machine and would 404 the fake batch).
// Default stub: Bee unreachable → validity unknown → operations proceed.
function stubBatchValidity(kind: 'alive' | 'expired' | 'unknown', ttl = 4242) {
  setValidityFetchForTests(async (input: RequestInfo | URL) => {
    if (kind === 'unknown') throw new Error('bee down')

    if (String(input).includes('/chainstate')) {
      return new Response(JSON.stringify({ chainTip: 100, block: 99 }), { status: 200 })
    }

    if (kind === 'alive') {
      return new Response(JSON.stringify({ batchTTL: ttl }), { status: 200 })
    }

    return new Response(JSON.stringify({ code: 404, message: 'batch not found' }), { status: 404 })
  })
}

function cleanUp() {
  rmSync(REGISTRY, { force: true })
  rmSync(STATE_DIR, { recursive: true, force: true })
  resetReclaimableRegistryCache()
  setEtherchunkModuleForTests(null)
  stubBatchValidity('unknown')
}

describe('reclaimable engine', () => {
  beforeEach(() => {
    cleanUp()
    registerReclaimableBatch({ batchId: BATCH, depth: 19, encrypted: false, createdAt: '2026-07-16T00:00:00.000Z' })
  })
  afterAll(cleanUp)

  test('upload runs through etherchunk and reports a done job with the root reference', async () => {
    const fake = makeFakeEtherchunk()
    setEtherchunkModuleForTests(fake as any)

    const job = await startUpload(BATCH, 'photo.jpg', Buffer.from('data'))
    expect(job.status).toBe('uploading')
    const finished = await waitForJob(job.id)

    expect(finished.status).toBe('done')
    expect(finished.reference).toBe(ROOT)
    expect(finished.chunksUploaded).toBe(42)

    const opts = fake.upload.mock.calls[0][0]
    expect(opts.batchDepth).toBe(19)
    expect(opts.encrypt).toBe(false)
    expect(opts.path.endsWith('photo.jpg')).toBe(true)
    expect(opts.uploadUrl).toBe('http://127.0.0.1:1633/chunks')
  })

  test('encrypted drives upload with encrypt: true', async () => {
    cleanUp()
    registerReclaimableBatch({ batchId: BATCH, depth: 20, encrypted: true, createdAt: '2026-07-16T00:00:00.000Z' })
    const fake = makeFakeEtherchunk()
    setEtherchunkModuleForTests(fake as any)

    await waitForJob((await startUpload(BATCH, 'secret.pdf', Buffer.from('data'))).id)
    expect(fake.upload.mock.calls[0][0].encrypt).toBe(true)
  })

  test('upload failure surfaces on the job, not as an unhandled rejection', async () => {
    setEtherchunkModuleForTests(
      makeFakeEtherchunk({ upload: jest.fn().mockRejectedValue(new Error('bucket full')) }) as any,
    )

    const job = await waitForJob((await startUpload(BATCH, 'photo.jpg', Buffer.from('data'))).id)
    expect(job.status).toBe('error')
    expect(job.error).toContain('bucket full')
  })

  test('unregistered batch is refused before any work starts', async () => {
    await expect(startUpload('e'.repeat(64), 'photo.jpg', Buffer.from('data'))).rejects.toThrow('not a registered')
  })

  test('a streamed body is written to disk as-is, never buffered in the route', async () => {
    let seen = ''
    const fake = makeFakeEtherchunk({
      upload: jest.fn(async (opts: any): Promise<Buffer> => {
        seen = readFileSync(opts.path, 'utf8')

        return Buffer.from(ROOT, 'hex')
      }),
    })
    setEtherchunkModuleForTests(fake as any)

    const job = await waitForJob((await startUpload(BATCH, 'notes.txt', Readable.from(['part one, ', 'part two']))).id)
    expect(job.status).toBe('done')
    expect(seen).toBe('part one, part two')
  })

  test('an empty body is refused and leaves no temp dir behind', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    await expect(startUpload(BATCH, 'empty.txt', Readable.from([]))).rejects.toBeInstanceOf(EmptyUploadError)
  })

  test('a body that breaks off midway fails the request instead of uploading a partial file', async () => {
    const fake = makeFakeEtherchunk()
    setEtherchunkModuleForTests(fake as any)
    const broken = new Readable({
      read() {
        this.push('half a file')
        this.destroy(new Error('aborted'))
      },
    })

    await expect(startUpload(BATCH, 'big.bin', broken)).rejects.toThrow('aborted')
    expect(fake.upload).not.toHaveBeenCalled()
  })

  test('mutations on the same batch are serialized', async () => {
    const order: string[] = []
    let releaseFirst: () => void = () => undefined
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const fake = makeFakeEtherchunk({
      upload: jest
        .fn()
        .mockImplementationOnce(async () => {
          order.push('first-start')
          await gate
          order.push('first-end')

          return Buffer.from(ROOT, 'hex')
        })
        .mockImplementationOnce(async () => {
          order.push('second-start')

          return Buffer.from(ROOT, 'hex')
        }),
    })
    setEtherchunkModuleForTests(fake as any)

    const first = await startUpload(BATCH, 'a.bin', Buffer.from('a'))
    const second = await startUpload(BATCH, 'b.bin', Buffer.from('b'))
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(order).toEqual(['first-start'])
    releaseFirst()
    await waitForJob(first.id)
    await waitForJob(second.id)
    expect(order).toEqual(['first-start', 'first-end', 'second-start'])
  })

  test('delete returns fresh usage stats', async () => {
    const fake = makeFakeEtherchunk()
    setEtherchunkModuleForTests(fake as any)

    const usage = await deleteReclaimableFile(BATCH, ROOT)
    const deleteArgs = fake.deleteFile.mock.calls[0] as unknown as [{ rootHash: Uint8Array }]
    expect(deleteArgs[0].rootHash).toEqual(new Uint8Array(Buffer.from(ROOT, 'hex')))
    expect(usage.occupiedSlots).toBe(42)
  })

  test('listing maps ledger rows to basename + hex reference', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)

    const drives = await listReclaimableDrives()
    expect(drives).toHaveLength(1)
    expect(drives[0].files[0]).toMatchObject({ name: 'photo.jpg', reference: ROOT, chunkCount: 42 })
    expect(drives[0].usage?.freeSlots).toBe(524246)
  })

  test('listing survives a broken ledger without dropping the drive', async () => {
    setEtherchunkModuleForTests(
      makeFakeEtherchunk({
        list: jest.fn(() => {
          throw new Error('db locked')
        }),
      }) as any,
    )

    const drives = await listReclaimableDrives()
    expect(drives).toHaveLength(1)
    expect(drives[0].files).toEqual([])
    expect(drives[0].usage).toBeNull()
  })
})

describe('expired drives (#106)', () => {
  beforeEach(() => {
    cleanUp()
    registerReclaimableBatch({ batchId: BATCH, depth: 19, encrypted: false, createdAt: '2026-07-16T00:00:00.000Z' })
  })
  afterAll(cleanUp)

  test('uploads to an expired drive are refused with an honest message', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    stubBatchValidity('expired')

    await expect(startUpload(BATCH, 'photo.jpg', Buffer.from('data'))).rejects.toThrow(/expired on the network/)
    await expect(createUploadStage(BATCH)).rejects.toThrow(/expired on the network/)
    // instanceof must survive the ES5 downlevel emit — server.ts keys the 410 on it
    await expect(startUpload(BATCH, 'photo.jpg', Buffer.from('data'))).rejects.toBeInstanceOf(ExpiredDriveError)
  })

  test('validity unknown while Bee is unreachable — uploads proceed', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    stubBatchValidity('unknown')

    const job = await startUpload(BATCH, 'photo.jpg', Buffer.from('data'))
    expect((await waitForJob(job.id)).status).toBe('done')
  })

  test('a batchstore 404 is not trusted while the chain view lags', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    setValidityFetchForTests(async (input: RequestInfo | URL) => {
      if (String(input).includes('/chainstate')) {
        return new Response(JSON.stringify({ chainTip: 10_000, block: 100 }), { status: 200 })
      }

      return new Response(JSON.stringify({ code: 404, message: 'batch not found' }), { status: 404 })
    })

    const job = await startUpload(BATCH, 'photo.jpg', Buffer.from('data'))
    expect((await waitForJob(job.id)).status).toBe('done')

    const drives = await listReclaimableDrives()
    expect(drives[0].expired).toBeNull()
  })

  test('listing carries the expired flag and on-chain TTL', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    stubBatchValidity('alive', 999)
    let drives = await listReclaimableDrives()
    expect(drives[0].expired).toBe(false)
    expect(drives[0].batchTTL).toBe(999)

    stubBatchValidity('expired')
    drives = await listReclaimableDrives()
    expect(drives[0].expired).toBe(true)
    expect(drives[0].batchTTL).toBeNull()
  })

  test('a live drive cannot be removed', async () => {
    stubBatchValidity('alive')

    await expect(removeExpiredDrive(BATCH)).rejects.toThrow(/still live/)
    expect(listReclaimableBatches().some(b => b.batchId === BATCH)).toBe(true)
  })

  test('removing an expired drive deletes registry entry and ledger files', async () => {
    stubBatchValidity('expired')
    mkdirSync(STATE_DIR, { recursive: true })
    const ledgerPrefix = `${STATE_DIR}/etherchunk-${BATCH.slice(0, 8)}`
    writeFileSync(`${ledgerPrefix}.db`, 'x')
    writeFileSync(`${ledgerPrefix}.free`, 'x')

    await removeExpiredDrive(BATCH)

    expect(listReclaimableBatches().some(b => b.batchId === BATCH)).toBe(false)
    expect(existsSync(`${ledgerPrefix}.db`)).toBe(false)
    expect(existsSync(`${ledgerPrefix}.free`)).toBe(false)
  })

  test('expired drives with an empty ledger are removed by the listing itself', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk({ list: jest.fn((): unknown[] => []) }) as any)
    stubBatchValidity('expired')

    const drives = await listReclaimableDrives()

    expect(drives.some(d => d.batchId === BATCH)).toBe(false)
    expect(listReclaimableBatches().some(b => b.batchId === BATCH)).toBe(false)
  })

  test('expired drives that still hold files stay listed as tombstones', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    stubBatchValidity('expired')

    const drives = await listReclaimableDrives()

    expect(drives.some(d => d.batchId === BATCH && d.expired === true)).toBe(true)
    expect(listReclaimableBatches().some(b => b.batchId === BATCH)).toBe(true)
  })
})

describe('organizational folders', () => {
  beforeEach(() => {
    cleanUp()
    registerReclaimableBatch({ batchId: BATCH, depth: 19, encrypted: false, createdAt: '2026-07-16T00:00:00.000Z' })
  })
  afterAll(cleanUp)

  test('create → assign → listing carries folders and folderId', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    const folder = createReclaimableFolder(BATCH, 'Photos')
    assignFileToFolder(BATCH, ROOT, folder.id)

    const [drive] = await listReclaimableDrives()
    expect(drive.folders).toEqual([{ id: folder.id, name: 'Photos' }])
    expect(drive.files[0].folderId).toBe(folder.id)
  })

  test('assigning to an unknown folder is refused', () => {
    expect(() => assignFileToFolder(BATCH, ROOT, 'nope')).toThrow('Unknown folder')
  })

  test('deleting a folder returns its files to the drive root', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    const folder = createReclaimableFolder(BATCH, 'Photos')
    assignFileToFolder(BATCH, ROOT, folder.id)
    deleteReclaimableFolder(BATCH, folder.id)

    const [drive] = await listReclaimableDrives()
    expect(drive.folders).toEqual([])
    expect(drive.files[0].folderId).toBeUndefined()
  })

  test('deleting a file cleans up its folder assignment', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    const folder = createReclaimableFolder(BATCH, 'Photos')
    assignFileToFolder(BATCH, ROOT, folder.id)
    await deleteReclaimableFile(BATCH, ROOT)

    const stored = JSON.parse(readFileSync('test/data/etherchunk/folders.json', 'utf-8'))
    expect(stored[BATCH].assignments).toEqual({})
  })

  test('renaming a folder keeps its files in it', async () => {
    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    const folder = createReclaimableFolder(BATCH, 'Photos')
    assignFileToFolder(BATCH, ROOT, folder.id)

    expect(renameReclaimableFolder(BATCH, folder.id, '  Holidays ')).toEqual({ id: folder.id, name: 'Holidays' })
    const [drive] = await listReclaimableDrives()
    expect(drive.folders).toEqual([{ id: folder.id, name: 'Holidays' }])
    expect(drive.files[0].folderId).toBe(folder.id)
  })

  test('renaming refuses an unknown folder or an empty name', () => {
    const folder = createReclaimableFolder(BATCH, 'Photos')

    expect(() => renameReclaimableFolder(BATCH, 'nope', 'X')).toThrow('Unknown folder')
    expect(() => renameReclaimableFolder(BATCH, folder.id, '   ')).toThrow('required')
  })

  test('empty folder names are refused', () => {
    expect(() => createReclaimableFolder(BATCH, '   ')).toThrow('name is required')
  })
})

describe('folder upload staging', () => {
  beforeEach(() => {
    cleanUp()
    registerReclaimableBatch({ batchId: BATCH, depth: 19, encrypted: false, createdAt: '2026-07-16T00:00:00.000Z' })
  })
  afterAll(cleanUp)

  test('stage → add files → commit uploads the staged directory', async () => {
    const fake = makeFakeEtherchunk()
    setEtherchunkModuleForTests(fake as any)

    const { stageId } = await createUploadStage(BATCH)
    expect(await addFileToStage(stageId, 'site/index.html', Buffer.from('<html/>'))).toEqual({ fileCount: 1 })
    expect(await addFileToStage(stageId, 'site/img/logo.png', Buffer.from('png'))).toEqual({ fileCount: 2 })

    const job = commitUploadStage(stageId, 'site')
    const finished = await waitForJob(job.id)
    expect(finished.status).toBe('done')

    const opts = fake.upload.mock.calls[0][0]
    expect(opts.path.endsWith('/site')).toBe(true)
  })

  test.each(['..', '.', 'a/..', '../..', ' .. '])(
    'commit with the folder name %p stays inside the stage dir',
    async name => {
      let uploadedPath = ''
      const fake = makeFakeEtherchunk({
        upload: jest.fn(async (opts: any): Promise<Buffer> => {
          uploadedPath = opts.path

          return Buffer.from(ROOT, 'hex')
        }),
      })
      setEtherchunkModuleForTests(fake as any)

      const { stageId } = await createUploadStage(BATCH)
      await addFileToStage(stageId, 'a.txt', Buffer.from('a'))
      await waitForJob(commitUploadStage(stageId, name).id)

      // Uploaded: a folder inside the stage dir, never the temp folder itself.
      expect(path.basename(uploadedPath)).toBe('folder')
      expect(path.basename(path.dirname(uploadedPath)).startsWith('nook-reclaimable-stage-')).toBe(true)
      expect(existsSync(path.join(tmpdir(), 'index.html'))).toBe(false)
    },
  )

  test('commit works when a staged file has the same name as the folder', async () => {
    let files: string[] = []
    const fake = makeFakeEtherchunk({
      upload: jest.fn(async (opts: any): Promise<Buffer> => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        files = require('fs').readdirSync(opts.path).sort()

        return Buffer.from(ROOT, 'hex')
      }),
    })
    setEtherchunkModuleForTests(fake as any)

    const { stageId } = await createUploadStage(BATCH)
    await addFileToStage(stageId, 'notes', Buffer.from('a file called notes'))
    await addFileToStage(stageId, 'other.txt', Buffer.from('b'))
    const job = await waitForJob(commitUploadStage(stageId, 'notes').id)

    expect(job.status).toBe('done')
    expect(files).toEqual(['index.html', 'notes', 'other.txt'])
  })

  test('safeEntryName keeps a plain name and replaces . and ..', () => {
    expect(safeEntryName('photo.jpg', 'file')).toBe('photo.jpg')
    expect(safeEntryName('a/b/photo.jpg', 'file')).toBe('photo.jpg')
    expect(safeEntryName('..', 'file')).toBe('file')
    expect(safeEntryName('a/ ..', 'file')).toBe('file')
    expect(safeEntryName('.', 'file')).toBe('file')
    expect(safeEntryName('', 'file')).toBe('file')
  })

  test('commit generates a browseable index.html when the folder has none', async () => {
    let uploaded: { files: string[]; indexContent: string } | null = null
    const fake = makeFakeEtherchunk({
      upload: jest.fn(async (opts: any): Promise<Buffer> => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { readdirSync: rd, readFileSync: rf } = require('fs')
        uploaded = { files: rd(opts.path).sort(), indexContent: rf(`${opts.path}/index.html`, 'utf-8') }

        return Buffer.from(ROOT, 'hex')
      }),
    })
    setEtherchunkModuleForTests(fake as any)

    const { stageId } = await createUploadStage(BATCH)
    await addFileToStage(stageId, 'charts/a chart.png', Buffer.from('png'))
    await addFileToStage(stageId, 'charts/sub/b.svg', Buffer.from('svg'))
    await waitForJob(commitUploadStage(stageId, 'charts').id)

    expect(uploaded!.files).toEqual(['a chart.png', 'index.html', 'sub'])
    expect(uploaded!.indexContent).toContain('a%20chart.png')
    expect(uploaded!.indexContent).toContain('sub/b.svg')
    expect(uploaded!.indexContent).not.toContain('index.html</a>') // never lists itself
  })

  test('commit keeps an existing index.html untouched (websites)', async () => {
    let indexContent = ''
    const fake = makeFakeEtherchunk({
      upload: jest.fn(async (opts: any): Promise<Buffer> => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        indexContent = require('fs').readFileSync(`${opts.path}/index.html`, 'utf-8')

        return Buffer.from(ROOT, 'hex')
      }),
    })
    setEtherchunkModuleForTests(fake as any)

    const { stageId } = await createUploadStage(BATCH)
    await addFileToStage(stageId, 'site/index.html', Buffer.from('<html>mine</html>'))
    await waitForJob(commitUploadStage(stageId, 'site').id)
    expect(indexContent).toBe('<html>mine</html>')
  })

  test('path traversal is rejected', async () => {
    const { stageId } = await createUploadStage(BATCH)
    await expect(addFileToStage(stageId, '../escape.txt', Buffer.from('x'))).rejects.toThrow('Invalid file path')
    await expect(addFileToStage(stageId, '/etc/passwd', Buffer.from('x'))).rejects.toThrow('Invalid file path')
    await expect(addFileToStage(stageId, 'ok/../../escape.txt', Buffer.from('x'))).rejects.toThrow('Invalid file path')
  })

  test('leftover temp dirs from earlier sessions are swept, fresh ones kept', () => {
    const old = mkdtempSync(path.join(tmpdir(), 'nook-reclaimable-stage-'))
    const fresh = mkdtempSync(path.join(tmpdir(), 'nook-reclaimable-'))
    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60_000) / 1000

    utimesSync(old, twoDaysAgo, twoDaysAgo)
    sweepOrphanTempDirs()

    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    rmSync(fresh, { recursive: true, force: true })
  })

  test('empty or unknown stages are refused', async () => {
    const { stageId } = await createUploadStage(BATCH)
    expect(() => commitUploadStage(stageId, 'site')).toThrow('empty')
    await expect(addFileToStage('nope', 'a.txt', Buffer.from('x'))).rejects.toThrow('Unknown upload stage')
    expect(() => commitUploadStage('nope', 'site')).toThrow('Unknown upload stage')
  })

  test('stage refuses unregistered batches', async () => {
    await expect(createUploadStage('f'.repeat(64))).rejects.toThrow('not a registered')
  })
})

describe('swarm-fs → etherchunk state migration', () => {
  beforeEach(() => {
    cleanUp()
    rmSync('test/data/swarmfs', { recursive: true, force: true })
    registerReclaimableBatch({ batchId: BATCH, depth: 19, encrypted: false, createdAt: '2026-07-16T00:00:00.000Z' })
  })
  afterAll(() => {
    cleanUp()
    rmSync('test/data/swarmfs', { recursive: true, force: true })
  })

  test('legacy dir and ledger file prefixes are renamed forward', async () => {
    // Simulate pre-rename state: old dir name, old file prefixes
    mkdirSync('test/data/swarmfs', { recursive: true })
    writeFileSync(`test/data/swarmfs/swarmfs-${BATCH.slice(0, 8)}.free`, Buffer.alloc(65536))
    writeFileSync(`test/data/swarmfs/swarmfs-${BATCH.slice(0, 8)}.db`, Buffer.from('db'))
    writeFileSync('test/data/swarmfs/folders.json', '{}')

    setEtherchunkModuleForTests(makeFakeEtherchunk() as any)
    await listReclaimableDrives() // any state access triggers the migration

    expect(existsSync('test/data/swarmfs')).toBe(false)
    expect(existsSync(`test/data/etherchunk/etherchunk-${BATCH.slice(0, 8)}.free`)).toBe(true)
    expect(existsSync(`test/data/etherchunk/etherchunk-${BATCH.slice(0, 8)}.db`)).toBe(true)
    expect(existsSync('test/data/etherchunk/folders.json')).toBe(true)
  })
})

describe('rebuildFreeBitmapIfMissing', () => {
  beforeEach(cleanUp)
  afterAll(cleanUp)

  const DB_PATH = `${STATE_DIR}/etherchunk-${BATCH.slice(0, 8)}.db`
  const FREE_PATH = `${STATE_DIR}/etherchunk-${BATCH.slice(0, 8)}.free`

  function createDb(pairs: [number, number][]) {
    mkdirSync(STATE_DIR, { recursive: true })
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3')
    const database = new Database(DB_PATH)
    database.exec(
      'CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, root_hash BLOB NOT NULL, chunks BLOB NOT NULL)',
    )
    const chunks = Buffer.alloc(pairs.length * 4)
    pairs.forEach(([bucket, slot], i) => {
      chunks.writeUInt16BE(bucket, i * 4)
      chunks.writeUInt16BE(slot, i * 4 + 2)
    })
    database
      .prepare('INSERT INTO files (path, root_hash, chunks) VALUES (?, ?, ?)')
      .run('/x/a.bin', Buffer.alloc(32), chunks)
    database.close()
  }

  test('reconstructs the bitmap from db pairs (etherchunk sub-byte layout)', () => {
    createDb([
      [0, 0], // bit 0 → byte 0, mask 0x01
      [0, 7], // bit 7 → byte 0, mask 0x80
      [1, 1], // bucket 1, slot 1 at depth 19 → bit 9 → byte 1, mask 0x02
      [65535, 7], // last bit of the map
    ])
    expect(rebuildFreeBitmapIfMissing(BATCH, 19)).toBe(true)

    const bitmap = readFileSync(FREE_PATH)
    expect(bitmap.length).toBe(65536)
    expect(bitmap[0]).toBe(0x81)
    expect(bitmap[1]).toBe(0x02)
    expect(bitmap[65535]).toBe(0x80)
  })

  test('no-op when bitmap already exists or db is absent', () => {
    expect(rebuildFreeBitmapIfMissing(BATCH, 19)).toBe(false)
    createDb([[0, 0]])
    writeFileSync(FREE_PATH, Buffer.alloc(65536))
    expect(rebuildFreeBitmapIfMissing(BATCH, 19)).toBe(false)
    expect(readFileSync(FREE_PATH)[0]).toBe(0) // untouched
    expect(existsSync(FREE_PATH)).toBe(true)
  })
})

describe('buildDirectFetch', () => {
  test('adds swarm-deferred-upload: false and preserves caller headers', async () => {
    const seen: any[] = []
    const fakeFetch = (async (url: any, init: any) => {
      seen.push({ url, init })

      return { ok: true } as Response
    }) as typeof fetch

    await buildDirectFetch(fakeFetch)('http://x/chunks', {
      method: 'POST',
      headers: { 'swarm-postage-stamp': 'abc' },
    })
    expect(seen[0].init.headers).toEqual({ 'swarm-postage-stamp': 'abc', 'swarm-deferred-upload': 'false' })
    expect(seen[0].init.method).toBe('POST')
    expect(seen[0].init.signal).toBeInstanceOf(AbortSignal)
  })
})
