import { parseTokenAmount } from './amount'

const BZZ_DECIMALS = 16
const DAI_DECIMALS = 18

export type WithdrawPlan =
  | { error: string }
  /** All the xDAI: the server works the amount out, less the fee, when it sends. */
  | { token: 'dai'; all: true }
  | { token: 'dai'; all: false; amount: bigint }
  /** `fromChequebook`: what must first move from the bandwidth balance into the wallet. */
  | { token: 'bzz'; amount: bigint; fromChequebook: bigint }

/**
 * What a withdraw will do, from what was typed and the balances — exact
 * numbers throughout. `isMax`: the amount field still holds what the Max
 * button put there; the shown text has 4 decimals, the real maximum has more.
 */
export function planWithdraw(input: {
  token: 'bzz' | 'dai'
  text: string
  isMax: boolean
  walletPlur: bigint
  chequebookPlur: bigint
}): WithdrawPlan {
  const { token, text, isMax, walletPlur, chequebookPlur } = input

  if (token === 'dai') {
    if (isMax) return { token, all: true }
    const amount = parseTokenAmount(text, DAI_DECIMALS)

    if (amount === null || amount <= 0n) return { error: 'Enter a valid amount' }

    return { token, all: false, amount }
  }

  const amount = isMax ? walletPlur + chequebookPlur : parseTokenAmount(text, BZZ_DECIMALS)

  if (amount === null || amount <= 0n) return { error: 'Enter a valid amount' }

  const fromChequebook = amount > walletPlur ? amount - walletPlur : 0n

  if (fromChequebook > chequebookPlur) return { error: 'Insufficient total balance (wallet + bandwidth)' }

  return { token, amount, fromChequebook }
}
