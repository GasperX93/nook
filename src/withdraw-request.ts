import { utils } from 'ethers'

import { isPositiveAmount } from './input-checks'

/**
 * What POST /withdraw and POST /chequebook-withdraw accept. Checked before a
 * key is read or anything is signed: the amount is a whole number of the
 * token's smallest unit, above zero; the token is one of the two Nook knows
 * (anything else used to be sent as xDAI).
 */
export interface WithdrawOrder {
  token: 'bzz' | 'dai'
  to: string
  /** Smallest units, as a decimal string. Empty for `max`. */
  amount: string
  /** xDAI only: all there is, less the fee — the amount is worked out when it is sent. */
  max: boolean
}

export function parseWithdrawRequest(body: unknown): WithdrawOrder | { error: string } {
  const { token, amount, to, max } = (body ?? {}) as Record<string, unknown>

  if (token !== 'bzz' && token !== 'dai') return { error: 'token must be bzz or dai' }

  if (typeof to !== 'string' || !utils.isAddress(to)) return { error: 'Invalid destination address' }

  if (max === true) {
    if (token !== 'dai') return { error: 'max is for xDAI only' }

    return { token, to, amount: '', max: true }
  }

  if (!isPositiveAmount(amount)) return { error: 'amount must be a whole number above zero' }

  return { token, to, amount, max: false }
}

/** The amount for POST /chequebook-withdraw, or null. */
export function parseChequebookAmount(body: unknown): bigint | null {
  const { amount } = (body ?? {}) as Record<string, unknown>

  return isPositiveAmount(amount) ? BigInt(amount) : null
}
