import { BigNumber } from 'ethers'

import { maxSendable } from '../src/blockchain'
import { parseChequebookAmount, parseWithdrawRequest } from '../src/withdraw-request'

const TO = '0x' + 'bb'.repeat(20)

describe('withdraw requests', () => {
  it('accepts a whole amount of xBZZ or xDAI to an address', () => {
    expect(parseWithdrawRequest({ token: 'bzz', amount: '10000000000000000', to: TO })).toEqual({
      token: 'bzz',
      amount: '10000000000000000',
      to: TO,
      max: false,
    })
    expect(parseWithdrawRequest({ token: 'dai', amount: '1', to: TO })).toMatchObject({ token: 'dai', amount: '1' })
  })

  // Any other token name used to be sent as xDAI.
  it('refuses a token it does not know', () => {
    expect(parseWithdrawRequest({ token: 'xdai', amount: '1', to: TO })).toEqual({ error: 'token must be bzz or dai' })
    expect(parseWithdrawRequest({ amount: '1', to: TO })).toHaveProperty('error')
    expect(parseWithdrawRequest(null)).toHaveProperty('error')
  })

  it('refuses an amount that is not a whole number above zero', () => {
    for (const amount of ['0', '-1', '1.5', '1e18', '0x10', '', ' 5', 5, null, undefined]) {
      expect(parseWithdrawRequest({ token: 'bzz', amount, to: TO })).toEqual({
        error: 'amount must be a whole number above zero',
      })
    }
  })

  it('refuses a destination that is not an address', () => {
    expect(parseWithdrawRequest({ token: 'bzz', amount: '1', to: '0x123' })).toEqual({
      error: 'Invalid destination address',
    })
    expect(parseWithdrawRequest({ token: 'bzz', amount: '1' })).toHaveProperty('error')
  })

  it('takes "all of it" for xDAI only, and needs no amount then', () => {
    expect(parseWithdrawRequest({ token: 'dai', max: true, to: TO })).toEqual({
      token: 'dai',
      to: TO,
      amount: '',
      max: true,
    })
    expect(parseWithdrawRequest({ token: 'bzz', max: true, to: TO })).toEqual({ error: 'max is for xDAI only' })
    // Only the boolean true means it.
    expect(parseWithdrawRequest({ token: 'dai', max: 'true', to: TO })).toHaveProperty('error')
  })

  it('reads the chequebook amount as an exact number', () => {
    expect(parseChequebookAmount({ amount: '123456789012345678901234567890' })).toBe(
      BigInt('123456789012345678901234567890'),
    )
    expect(parseChequebookAmount({ amount: '0' })).toBeNull()
    expect(parseChequebookAmount({ amount: '-3' })).toBeNull()
    expect(parseChequebookAmount({ amount: '1&foo=bar' })).toBeNull()
    expect(parseChequebookAmount({})).toBeNull()
  })
})

describe('sending all the xDAI', () => {
  const gwei = (n: number) => BigNumber.from(n).mul(1_000_000_000)

  it('keeps back the most the transfer can cost', () => {
    const balance = BigNumber.from('1000000000000000000')
    const value = maxSendable(balance, gwei(2), BigNumber.from(21000))

    expect(value.toString()).toBe('999958000000000000')
    expect(value.add(gwei(2).mul(21000)).eq(balance)).toBe(true)
  })

  it('refuses when the balance does not cover the fee', () => {
    expect(() => maxSendable(gwei(2).mul(21000), gwei(2), BigNumber.from(21000))).toThrow(/INSUFFICIENT_FUNDS/)
    expect(() => maxSendable(BigNumber.from(0), gwei(2), BigNumber.from(21000))).toThrow(/INSUFFICIENT_FUNDS/)
  })
})
