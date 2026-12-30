import { BigNumber, utils } from 'ethers'

import {
  feesFrom,
  friendlyChainError,
  gasLimitWithMargin,
  MIN_PRIORITY_FEE,
  refusedByReceiver,
} from '../src/blockchain'
import { configWithoutSecrets } from '../src/status'

describe('transaction fees (F-2)', () => {
  it('pays at least the minimum tip even when the node suggests ~1 wei', () => {
    const fees = feesFrom(BigNumber.from(20), BigNumber.from(1))

    expect(fees.maxPriorityFeePerGas.eq(MIN_PRIORITY_FEE)).toBe(true)
    expect(fees.type).toBe(2)
  })

  it('leaves the tip intact when the base fee rises before inclusion', () => {
    // The failure seen live: cap = gasPrice = base + 1 → a +1 base fee left a 0 tip.
    const base = BigNumber.from(20)
    const fees = feesFrom(base, null)
    const laterBase = base.mul(2) // base fee may double and the tip still holds
    const effectiveTip = fees.maxFeePerGas.sub(laterBase)

    expect(effectiveTip.gte(fees.maxPriorityFeePerGas)).toBe(true)
  })

  it('keeps a higher suggested tip', () => {
    const tip = utils.parseUnits('3', 'gwei')

    expect(feesFrom(BigNumber.from(20), tip).maxPriorityFeePerGas.eq(tip)).toBe(true)
  })

  it('turns the raw FeeTooLow RPC error into a readable message', () => {
    const raw =
      'processing response error (body="{\\"jsonrpc\\":\\"2.0\\",\\"error\\":{\\"code\\":-32000,\\"message\\":\\"FeeTooLow, EffectivePriorityFeePerGas too low 0 < 1, BaseFee: 18\\"}}")'

    expect(friendlyChainError(raw)).toBe('The network fee changed while sending — please try again.')
    expect(friendlyChainError('replacement transaction underpriced')).toBeNull()
  })
})

describe('xDAI to a contract', () => {
  it('a plain transfer keeps its exact gas; a contract gets a fifth more', () => {
    expect(gasLimitWithMargin(BigNumber.from(21_000)).toNumber()).toBe(21_000)
    expect(gasLimitWithMargin(BigNumber.from(50_000)).toNumber()).toBe(60_000)
  })

  it('a reverted gas estimate means the address refused the transfer', () => {
    expect(refusedByReceiver({ code: 'UNPREDICTABLE_GAS_LIMIT', message: 'cannot estimate gas' })).toBe(true)
    expect(refusedByReceiver(new Error('execution reverted'))).toBe(true)
  })

  it('not enough funds, or a network error, is not a refusal', () => {
    expect(
      refusedByReceiver({ code: 'INSUFFICIENT_FUNDS', message: 'insufficient funds for gas * price + value' }),
    ).toBe(false)
    expect(refusedByReceiver(new Error('timeout'))).toBe(false)
    expect(refusedByReceiver(null)).toBe(false)
  })
})

describe('config in /status', () => {
  it('an empty or broken config.yaml gives an empty config, not an error', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const parsed of [undefined, null, 'just text', ['a', 'list']] as any[]) {
      expect(configWithoutSecrets(parsed)).toEqual({})
    }
    expect(configWithoutSecrets({ password: 'x', 'api-addr': ':1633' })).toEqual({ 'api-addr': ':1633' })
  })
})
