jest.mock('env-paths', () =>
  jest.fn().mockImplementation(() => ({
    data: 'test/data/status-spec',
    config: 'test/data/status-spec',
    cache: 'test/data/status-spec',
    log: 'test/data/status-spec',
    temp: 'test/data/status-spec',
  })),
)
jest.mock('../src/notify', () => ({ createNotification: jest.fn() }))
jest.mock('../src/downloader', () => ({ isBeeAssetReady: () => true }))

import { mkdirSync, rmSync, writeFileSync } from 'fs'

import { getStatus } from '../src/status'

const DATA = 'test/data/status-spec'

function reset() {
  rmSync(DATA, { recursive: true, force: true })
  mkdirSync(DATA, { recursive: true })
}

beforeEach(reset)
afterAll(() => rmSync(DATA, { recursive: true, force: true }))

describe('/status', () => {
  it('answers without config or address before Bee is initialised', () => {
    const status = getStatus()

    expect(status.config).toBeUndefined()
    expect(status.address).toBeUndefined()
    expect(status.assetsReady).toBe(true)
  })

  it('shows the config without the password', () => {
    mkdirSync(`${DATA}/data-dir/keys`, { recursive: true })
    writeFileSync(`${DATA}/config.yaml`, 'api-addr: 127.0.0.1:1633\npassword: s3cret\nmainnet: yes-please\n')
    writeFileSync(`${DATA}/data-dir/keys/swarm.key`, JSON.stringify({ address: 'aa'.repeat(20) }))

    const status = getStatus()

    expect(status.config).toEqual({ 'api-addr': '127.0.0.1:1633', mainnet: 'yes-please' })
    expect(JSON.stringify(status)).not.toContain('s3cret')
    expect(status.address).toBe('aa'.repeat(20))
  })

  // The data folder is created before Bee writes its key (first start), and a
  // half-written key file must not turn every /status poll into a 500.
  it('still answers when the key file is missing or unreadable', () => {
    mkdirSync(`${DATA}/data-dir/keys`, { recursive: true })
    writeFileSync(`${DATA}/config.yaml`, 'api-addr: 127.0.0.1:1633\npassword: s3cret\n')

    expect(getStatus().address).toBeUndefined()
    expect(getStatus().config).toEqual({ 'api-addr': '127.0.0.1:1633' })

    writeFileSync(`${DATA}/data-dir/keys/swarm.key`, '{ not json')
    expect(getStatus().address).toBeUndefined()
  })
})
