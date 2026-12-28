import {
  isBatchDepth,
  isBatchId,
  isCollectionPath,
  isPlainObject,
  isPositiveAmount,
  isSwarmReference,
} from '../src/input-checks'

describe('input checks', () => {
  it('a config change must be a plain object', () => {
    expect(isPlainObject({ 'api-addr': '127.0.0.1:1633' })).toBe(true)
    expect(isPlainObject({})).toBe(true)
    // Each of these was written into config.yaml key by key before.
    expect(isPlainObject('mainnet: false')).toBe(false)
    expect(isPlainObject(['a', 'b'])).toBe(false)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject(undefined)).toBe(false)
  })

  it('a batch id is 64 hex characters', () => {
    expect(isBatchId('ab'.repeat(32))).toBe(true)
    expect(isBatchId('AB'.repeat(32))).toBe(true)
    expect(isBatchId('0x' + 'ab'.repeat(31))).toBe(false)
    expect(isBatchId('ab'.repeat(31))).toBe(false)
    expect(isBatchId('../stamps')).toBe(false)
    expect(isBatchId(undefined)).toBe(false)
  })

  it('a reference is 32, 64 or 81 bytes of hex', () => {
    expect(isSwarmReference('ab'.repeat(32))).toBe(true)
    expect(isSwarmReference('ab'.repeat(64))).toBe(true)
    expect(isSwarmReference('ab'.repeat(81))).toBe(true)
    expect(isSwarmReference('ab'.repeat(33))).toBe(false)
    // What a decoded route parameter can carry: a way out of /bzz/.
    expect(isSwarmReference('../../chequebook/address')).toBe(false)
    expect(isSwarmReference('')).toBe(false)
  })

  it('an amount is a whole number above zero, as a string', () => {
    expect(isPositiveAmount('1')).toBe(true)
    expect(isPositiveAmount('414720000')).toBe(true)
    expect(isPositiveAmount('0')).toBe(false)
    expect(isPositiveAmount('000')).toBe(false)
    expect(isPositiveAmount('-5')).toBe(false)
    expect(isPositiveAmount('1.5')).toBe(false)
    expect(isPositiveAmount('1e18')).toBe(false)
    expect(isPositiveAmount('0x10')).toBe(false)
    expect(isPositiveAmount(' 1')).toBe(false)
    expect(isPositiveAmount('')).toBe(false)
    expect(isPositiveAmount(5)).toBe(false)
    expect(isPositiveAmount('9'.repeat(79))).toBe(false)
  })

  it('a depth is a whole number from 17 to 255', () => {
    expect(isBatchDepth(17)).toBe(true)
    expect(isBatchDepth(22)).toBe(true)
    expect(isBatchDepth(16)).toBe(false)
    expect(isBatchDepth(256)).toBe(false)
    expect(isBatchDepth(20.5)).toBe(false)
    expect(isBatchDepth('20')).toBe(false)
    expect(isBatchDepth(NaN)).toBe(false)
  })

  it('a path inside a folder has no . or .. part', () => {
    expect(isCollectionPath('index.html')).toBe(true)
    expect(isCollectionPath('img/a b/č.png')).toBe(true)
    expect(isCollectionPath('notes..txt')).toBe(true)
    expect(isCollectionPath('../../wallet')).toBe(false)
    expect(isCollectionPath('a/../b')).toBe(false)
    expect(isCollectionPath('a/./b')).toBe(false)
    // One part once encoded (a%5C..%5Cb): a file may be named like this.
    expect(isCollectionPath('a\\..\\b')).toBe(true)
    expect(isCollectionPath(undefined)).toBe(false)
  })
})
