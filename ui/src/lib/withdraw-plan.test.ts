import { describe, expect, it } from 'vitest'

import { planWithdraw } from './withdraw-plan'

const BZZ = 10n ** 16n
const base = { isMax: false, walletPlur: 5n * BZZ, chequebookPlur: 2n * BZZ }

describe('planWithdraw', () => {
  it('sends a typed xBZZ amount from the wallet, exactly', () => {
    expect(planWithdraw({ ...base, token: 'bzz', text: '0.29' })).toEqual({
      token: 'bzz',
      amount: 29n * 10n ** 14n,
      fromChequebook: 0n,
    })
  })

  it('takes the part the wallet lacks from the bandwidth balance', () => {
    expect(planWithdraw({ ...base, token: 'bzz', text: '6.5' })).toEqual({
      token: 'bzz',
      amount: 65n * 10n ** 15n,
      fromChequebook: 15n * 10n ** 15n,
    })
    expect(planWithdraw({ ...base, token: 'bzz', text: '7.0001' })).toEqual({
      error: 'Insufficient total balance (wallet + bandwidth)',
    })
  })

  // The Max button shows 4 decimals; the balances have 16.
  it('Max for xBZZ is everything, to the last unit', () => {
    const walletPlur = 5n * BZZ + 123n
    const chequebookPlur = 2n * BZZ + 7n

    expect(planWithdraw({ token: 'bzz', text: '7.0000', isMax: true, walletPlur, chequebookPlur })).toEqual({
      token: 'bzz',
      amount: 7n * BZZ + 130n,
      fromChequebook: 2n * BZZ + 7n,
    })
  })

  // Sending the whole balance left nothing for the fee; the server works it out.
  it('Max for xDAI asks for all of it and names no amount', () => {
    expect(planWithdraw({ ...base, token: 'dai', text: '1.2345', isMax: true })).toEqual({ token: 'dai', all: true })
  })

  it('a typed xDAI amount has 18 decimals', () => {
    expect(planWithdraw({ ...base, token: 'dai', text: '0.1' })).toEqual({
      token: 'dai',
      all: false,
      amount: 10n ** 17n,
    })
  })

  it('refuses nothing, zero and nonsense', () => {
    for (const text of ['', '0', '0.0', '-1', 'abc', '1e3']) {
      expect(planWithdraw({ ...base, token: 'bzz', text })).toEqual({ error: 'Enter a valid amount' })
      expect(planWithdraw({ ...base, token: 'dai', text })).toEqual({ error: 'Enter a valid amount' })
    }
    expect(planWithdraw({ token: 'bzz', text: '0.0000', isMax: true, walletPlur: 0n, chequebookPlur: 0n })).toEqual({
      error: 'Enter a valid amount',
    })
  })
})
