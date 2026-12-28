import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Gift,
  History,
  Info,
  Wallet as WalletIcon,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import '@rainbow-me/rainbowkit/styles.css'
import '@upcoming/multichain-widget/styles.css'
import { MultichainWidget } from '@upcoming/multichain-widget'
import { beeApi, weiToDai, plurToBzz } from '../api/bee'
import { waitUntil } from '../lib/amount'
import { planWithdraw } from '../lib/withdraw-plan'
import { api } from '../api/client'
import { serverApi } from '../api/server'
import { useAddresses, useBeeHealth, useChequebookBalance, useWallet } from '../api/queries'
import { WIDGET_THEME } from '../theme'

export default function Wallet() {
  const queryClient = useQueryClient()
  const { data: wallet, isError: walletError } = useWallet()
  const { data: addresses } = useAddresses()
  const { isSuccess: beeOnline } = useBeeHealth()
  const { data: chequebook } = useChequebookBalance()
  const [copiedAddr, setCopiedAddr] = useState(false)
  const [giftCode, setGiftCode] = useState('')
  const [redeeming, setRedeeming] = useState(false)
  const [redeemError, setRedeemError] = useState<string | null>(null)
  const [redeemDone, setRedeemDone] = useState(false)
  const [topUpOpen, setTopUpOpen] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  // Activity (#139): server-proxied explorer history + Nook's own ledger labels
  const { data: activity } = useQuery({
    queryKey: ['server', 'wallet-activity'],
    queryFn: async () => serverApi.getWalletActivity(),
    refetchInterval: 120_000,
    retry: false,
  })
  // Right after funds move (R7-4): the explorer needs a moment to index the
  // tx, so re-read Activity (bypassing the server cache) every 10 s for two
  // minutes, and say so while it's pending.
  const [activityUpdating, setActivityUpdating] = useState(false)
  const followRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(
    () => () => {
      if (followRef.current) clearInterval(followRef.current)
    },
    [],
  )

  function followActivity() {
    if (followRef.current) clearInterval(followRef.current)
    setActivityUpdating(true)
    const known = new Set((activity?.rows ?? []).map(r => r.hash ?? `${r.at}`))
    let ticks = 0

    const tick = async () => {
      ticks++
      try {
        const fresh = await serverApi.getWalletActivity(true)

        queryClient.setQueryData(['server', 'wallet-activity'], fresh)

        if (fresh.rows.some(r => !known.has(r.hash ?? `${r.at}`))) ticks = 12
      } catch {
        // keep trying until the window closes
      }

      if (ticks >= 12 && followRef.current) {
        clearInterval(followRef.current)
        followRef.current = null
        setActivityUpdating(false)
      }
    }

    followRef.current = setInterval(() => void tick(), 10_000)
  }
  const [withdrawToken, setWithdrawToken] = useState<'bzz' | 'dai'>('bzz')
  const [withdrawAmount, setWithdrawAmount] = useState('')
  // What the Max button last put into the amount field (null: it was not used).
  const [maxText, setMaxText] = useState<string | null>(null)
  const [withdrawTo, setWithdrawTo] = useState('')
  const [withdrawing, setWithdrawing] = useState(false)
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  const [withdrawDone, setWithdrawDone] = useState(false)
  const [withdrawTxHash, setWithdrawTxHash] = useState<string | null>(null)
  const [showWithdraw, setShowWithdraw] = useState(false)

  const syncing = beeOnline && walletError
  const bzz = wallet ? Number(plurToBzz(wallet.bzzBalance)).toFixed(4) : syncing ? 'syncing…' : '—'
  const dai = wallet ? Number(weiToDai(wallet.nativeTokenBalance)).toFixed(4) : syncing ? 'syncing…' : '—'
  const address = addresses?.ethereum ?? ''
  const isEmpty =
    wallet && Number(plurToBzz(wallet.bzzBalance)) === 0 && Number(weiToDai(wallet.nativeTokenBalance)) === 0

  function copyAddress() {
    navigator.clipboard.writeText(address)
    setCopiedAddr(true)
    setTimeout(() => setCopiedAddr(false), 2000)
  }

  async function redeem() {
    if (!giftCode.trim()) return
    setRedeeming(true)
    setRedeemError(null)
    setRedeemDone(false)
    try {
      await api.redeem(giftCode.trim())
      setRedeemDone(true)
      setGiftCode('')
      followActivity()
      // Refetch immediately, then poll every 3s for up to 30s to catch delayed settlement
      queryClient.refetchQueries({ queryKey: ['bee', 'wallet'] })
      let ticks = 0
      const poll = setInterval(() => {
        queryClient.refetchQueries({ queryKey: ['bee', 'wallet'] })

        if (++ticks >= 10) clearInterval(poll)
      }, 3000)
      setTimeout(() => setRedeemDone(false), 30_000)
    } catch (err) {
      setRedeemError(err instanceof Error ? err.message : 'Redeem failed')
    } finally {
      setRedeeming(false)
    }
  }

  async function withdraw() {
    if (!withdrawAmount || !withdrawTo) return
    setWithdrawing(true)
    setWithdrawError(null)
    setWithdrawDone(false)

    try {
      const plan = planWithdraw({
        token: withdrawToken,
        text: withdrawAmount,
        // Still what the Max button put there → the exact maximum, not the 4 shown decimals.
        isMax: maxText !== null && withdrawAmount === maxText,
        walletPlur: wallet ? BigInt(wallet.bzzBalance) : 0n,
        chequebookPlur: chequebook ? BigInt(chequebook.availableBalance) : 0n,
      })

      if ('error' in plan) throw new Error(plan.error)

      let txHash: string

      if (plan.token === 'dai') {
        txHash = (
          plan.all
            ? await serverApi.withdrawAllDai(withdrawTo)
            : await serverApi.withdraw('dai', plan.amount.toString(), withdrawTo)
        ).txHash
      } else {
        // More than the wallet holds: the rest moves over from the bandwidth balance first.
        if (plan.fromChequebook > 0n) {
          await serverApi.chequebookWithdraw(plan.fromChequebook.toString())
          // That move is a transaction of its own. Wait until the wallet really
          // has the amount (a fixed 5 s pause was often too short, and the
          // withdraw then failed for lack of funds).
          const arrived = await waitUntil(beeApi.getWallet, w => BigInt(w.bzzBalance) >= plan.amount, {
            intervalMs: 3_000,
            timeoutMs: 90_000,
          })

          await queryClient.refetchQueries({ queryKey: ['bee', 'wallet'] })

          if (!arrived) {
            throw new Error(
              'The move from your bandwidth balance is still being confirmed. Wait a minute, then withdraw again.',
            )
          }
        }

        txHash = (await serverApi.withdraw('bzz', plan.amount.toString(), withdrawTo)).txHash
      }

      setWithdrawDone(true)
      followActivity()
      setWithdrawTxHash(txHash)
      setMaxText(null)
      setWithdrawAmount('')
      setWithdrawTo('')
      queryClient.invalidateQueries({ queryKey: ['bee', 'wallet'] })
      queryClient.invalidateQueries({ queryKey: ['bee', 'chequebook'] })
      setTimeout(() => {
        setWithdrawDone(false)
        setWithdrawTxHash(null)
      }, 30_000)
    } catch (err) {
      setWithdrawError(err instanceof Error ? err.message : 'Withdraw failed')
    } finally {
      setWithdrawing(false)
    }
  }

  function fillMax() {
    if (!wallet) return

    const text =
      withdrawToken === 'bzz'
        ? plurToBzz((BigInt(wallet.bzzBalance) + (chequebook ? BigInt(chequebook.availableBalance) : 0n)).toString())
        : weiToDai(wallet.nativeTokenBalance)

    setWithdrawAmount(text)
    setMaxText(text)
  }

  return (
    <div className="max-w-xl">
      <div className="space-y-5">
        {/* Address — full width slim row */}
        <div className="flex items-center gap-3 px-1">
          <span className="text-xs uppercase tracking-widest shrink-0" style={{ color: 'rgb(var(--fg-muted))' }}>
            Node wallet address
          </span>
          {address ? (
            <div className="flex items-center gap-1 min-w-0">
              <p className="font-mono text-xs min-w-0 truncate" style={{ color: 'rgb(var(--fg-muted))' }}>
                {address}
              </p>
              <button
                onClick={copyAddress}
                className="w-6 h-6 flex items-center justify-center rounded shrink-0 transition-colors"
                style={{ color: copiedAddr ? '#4ade80' : 'rgb(var(--fg-muted))' }}
              >
                {copiedAddr ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          ) : (
            <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
              Not available
            </p>
          )}
        </div>

        {/* Empty wallet warning — full width */}
        {isEmpty && (
          <div
            className="flex items-start gap-2 rounded-lg px-4 py-3"
            style={{ backgroundColor: 'rgba(247,104,8,0.08)', border: '1px solid rgba(247,104,8,0.25)' }}
          >
            <AlertTriangle size={13} className="shrink-0 mt-0.5" style={{ color: '#f76808' }} />
            <p className="text-xs" style={{ color: '#f76808' }}>
              Your wallet is empty. You need funds to buy storage — top up below.
            </p>
          </div>
        )}

        {/* Balances */}
        <div className="flex gap-3">
          <div className="rounded-xl border p-5 flex-1" style={{ backgroundColor: 'rgb(var(--bg-surface))' }}>
            <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'rgb(var(--fg-muted))' }}>
              xBZZ
            </p>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold tabular-nums">{bzz}</span>
              <span className="text-sm font-medium" style={{ color: 'rgb(var(--fg-muted))' }}>
                xBZZ
              </span>
            </div>
            <div className="flex items-center gap-1 mt-2">
              <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                Used for storage and bandwidth
              </p>
              <span className="relative group">
                <Info size={10} className="cursor-help" style={{ color: 'rgb(var(--fg-muted))' }} />
                <span
                  className="absolute bottom-full left-0 mb-1 px-2 py-1.5 rounded text-[10px] leading-tight w-48 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10"
                  style={{ backgroundColor: 'rgb(var(--fg))', color: 'rgb(var(--bg))' }}
                >
                  {chequebook && BigInt(chequebook.availableBalance) > 0 && (
                    <>
                      <span className="font-semibold">
                        Bandwidth: {Number(plurToBzz(chequebook.availableBalance)).toFixed(4)} xBZZ
                      </span>
                      <br />
                    </>
                  )}
                  xBZZ set aside for network bandwidth on large transfers. Auto-managed — tops up when low.
                </span>
              </span>
            </div>
            <button
              onClick={() => {
                setWithdrawToken('bzz')
                setWithdrawAmount('')
                setMaxText(null)
                setWithdrawTo('')
                setWithdrawError(null)
                setWithdrawDone(false)
                setShowWithdraw(true)
              }}
              className="flex items-center gap-1 text-[10px] mt-3 transition-colors"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              <ArrowUpRight size={10} />
              Withdraw
            </button>
          </div>
          <div className="rounded-xl border p-5 flex-1" style={{ backgroundColor: 'rgb(var(--bg-surface))' }}>
            <p className="text-xs uppercase tracking-widest mb-3" style={{ color: 'rgb(var(--fg-muted))' }}>
              xDAI
            </p>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold tabular-nums">{dai}</span>
              <span className="text-sm font-medium" style={{ color: 'rgb(var(--fg-muted))' }}>
                xDAI
              </span>
            </div>
            <p className="text-xs mt-2" style={{ color: 'rgb(var(--fg-muted))' }}>
              Used for gas fees
            </p>
            <button
              onClick={() => {
                setWithdrawToken('dai')
                setWithdrawAmount('')
                setMaxText(null)
                setWithdrawTo('')
                setWithdrawError(null)
                setWithdrawDone(false)
                setShowWithdraw(true)
              }}
              className="flex items-center gap-1 text-[10px] mt-3 transition-colors"
              style={{ color: 'rgb(var(--fg-muted))' }}
            >
              <ArrowUpRight size={10} />
              Withdraw
            </button>
          </div>
        </div>

        {/* Top up widget (collapsible) */}
        <div className="rounded-xl border" style={{ backgroundColor: 'rgb(var(--bg-surface))' }}>
          <button
            onClick={() => setTopUpOpen(!topUpOpen)}
            className="flex items-center justify-between w-full p-5 text-left"
          >
            <div>
              <div className="flex items-center gap-2">
                <WalletIcon size={13} style={{ color: 'rgb(var(--accent))' }} />
                <p className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--accent))' }}>
                  Add funds
                </p>
              </div>
              <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
                Fund your node wallet from any EVM-compatible chain using any token.
              </p>
            </div>
            {topUpOpen ? (
              <ChevronUp size={14} className="shrink-0 ml-3" style={{ color: 'rgb(var(--fg-muted))' }} />
            ) : (
              <ChevronDown size={14} className="shrink-0 ml-3" style={{ color: 'rgb(var(--fg-muted))' }} />
            )}
          </button>
          {topUpOpen && (
            <div className="px-5 pb-5">
              {address ? (
                <>
                  <p className="text-xs mb-3" style={{ color: 'rgb(var(--fg-muted))' }}>
                    Set how much xDAI and xBZZ you want to top up to your node.
                  </p>
                  <MultichainWidget
                    destination={address}
                    intent="arbitrary"
                    theme={WIDGET_THEME}
                    hooks={{
                      onCompletion: async () => {
                        queryClient.invalidateQueries({ queryKey: ['bee', 'wallet'] })
                      },
                    }}
                  />
                </>
              ) : (
                <p className="text-xs" style={{ color: 'rgb(var(--fg-muted))' }}>
                  Wallet address not available.
                </p>
              )}
            </div>
          )}
        </div>

        {/* Redeem gift code */}
        <div className="rounded-xl border p-5" style={{ backgroundColor: 'rgb(var(--bg-surface))' }}>
          <div className="flex items-center gap-2 mb-1">
            <Gift size={13} style={{ color: 'rgb(var(--accent))' }} />
            <p className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--fg-muted))' }}>
              Redeem gift code
            </p>
          </div>
          <p className="text-xs mb-4" style={{ color: 'rgb(var(--fg-muted))' }}>
            Paste a gift code to transfer its xBZZ and xDAI to your node wallet.
          </p>
          <div className="flex gap-3">
            <input
              type="text"
              value={giftCode}
              onChange={e => setGiftCode(e.target.value)}
              onKeyDown={async e => e.key === 'Enter' && redeem()}
              placeholder="Gift code…"
              className="flex-1 rounded-lg border px-3 py-2 text-sm font-mono focus:outline-none"
              style={{ backgroundColor: 'rgb(var(--bg))', color: 'rgb(var(--fg))' }}
            />
            <button
              onClick={redeem}
              disabled={redeeming || !giftCode.trim()}
              className="px-4 py-2 rounded-lg text-sm font-semibold disabled:opacity-40 transition-opacity shrink-0"
              style={{
                backgroundColor: redeemDone ? 'rgba(74,222,128,0.15)' : 'rgb(var(--accent))',
                color: redeemDone ? '#4ade80' : 'rgb(var(--primary-foreground))',
              }}
            >
              {redeeming ? 'Redeeming…' : redeemDone ? 'Done' : 'Redeem'}
            </button>
          </div>
          {redeemError && (
            <p className="text-xs mt-3" style={{ color: '#ef4444' }}>
              {redeemError}
            </p>
          )}
          {redeemDone && (
            <p className="text-xs mt-3" style={{ color: '#4ade80' }}>
              Gift code redeemed — balance updated.
            </p>
          )}
        </div>

        {/* Activity (#139, collapsible) — audit surface for automatic spending */}
        <div className="rounded-xl border" style={{ backgroundColor: 'rgb(var(--bg-surface))' }}>
          <button
            onClick={() => setActivityOpen(!activityOpen)}
            className="flex items-center justify-between w-full p-5 text-left"
          >
            <div>
              <div className="flex items-center gap-2">
                <History size={13} style={{ color: 'rgb(var(--accent))' }} />
                <p className="text-xs uppercase tracking-widest" style={{ color: 'rgb(var(--accent))' }}>
                  Activity
                </p>
                {activityUpdating && (
                  <span className="text-[11px]" style={{ color: 'rgb(var(--fg-muted))' }}>
                    · updating…
                  </span>
                )}
              </div>
              <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
                Every movement on your node wallet — including what Nook spends automatically.
              </p>
            </div>
            {activityOpen ? (
              <ChevronUp size={16} style={{ color: 'rgb(var(--fg-muted))' }} />
            ) : (
              <ChevronDown size={16} style={{ color: 'rgb(var(--fg-muted))' }} />
            )}
          </button>
          {activityOpen && (
            <div className="px-5 pb-5">
              {activity?.degraded && (
                <p className="text-[11px] mb-2" style={{ color: '#f59e0b' }}>
                  {activity.source === 'chain'
                    ? 'Block explorer unreachable — showing xBZZ movements of the last weeks, read from the chain. Plain xDAI transfers are not included.'
                    : "Block explorer unreachable — showing Nook's own records only."}
                </p>
              )}
              {activity && activity.rows.length === 0 && (
                <p className="text-xs py-3" style={{ color: 'rgb(var(--fg-muted))' }}>
                  No transactions yet.
                </p>
              )}
              {activity && activity.rows.length > 0 && (
                <div className="divide-y max-h-80 overflow-y-auto" style={{ borderColor: 'rgb(var(--border))' }}>
                  {activity.rows.map((row, i) => (
                    <div key={row.hash ?? i} className="flex items-center gap-3 py-2 text-xs">
                      {row.direction === 'out' ? (
                        <ArrowUpRight size={13} className="shrink-0" style={{ color: 'rgb(var(--fg-muted))' }} />
                      ) : (
                        <ArrowDownLeft size={13} className="shrink-0" style={{ color: '#4ade80' }} />
                      )}
                      <span className="font-medium shrink-0" style={{ color: 'rgb(var(--fg))' }}>
                        {/* "< 0.0001" (gas-only pings, R4-4) reads wrong with a sign. */}
                        {row.amount.startsWith('<') ? '' : row.direction === 'out' ? '−' : '+'}
                        {row.amount} {row.asset}
                      </span>
                      <span className="truncate flex-1" style={{ color: 'rgb(var(--fg-muted))' }}>
                        {row.label ??
                          (row.counterparty ? `${row.counterparty.slice(0, 8)}…${row.counterparty.slice(-4)}` : '')}
                      </span>
                      <span className="shrink-0" style={{ color: 'rgb(var(--fg-muted))' }}>
                        {new Date(row.at).toLocaleDateString()}
                      </span>
                      {row.hash && (
                        <a
                          href={`https://gnosisscan.io/tx/${row.hash}`}
                          target="_blank"
                          rel="noreferrer"
                          className="shrink-0"
                          style={{ color: 'rgb(var(--fg-muted))' }}
                          title="View on Gnosisscan"
                        >
                          <ExternalLink size={12} />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {address && (
                <a
                  href={`https://gnosisscan.io/address/${address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block mt-3 text-[11px] underline"
                  style={{ color: 'rgb(var(--fg-muted))' }}
                >
                  View full history on Gnosisscan →
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Withdraw modal */}
      {showWithdraw && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => !withdrawing && setShowWithdraw(false)}
        >
          <div
            className="rounded-xl border p-6 w-96 space-y-4 max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto"
            style={{ backgroundColor: 'rgb(var(--bg-surface))' }}
            onClick={e => e.stopPropagation()}
          >
            <div>
              <p className="text-sm font-semibold">Withdraw {withdrawToken === 'bzz' ? 'xBZZ' : 'xDAI'}</p>
              <p className="text-xs mt-1" style={{ color: 'rgb(var(--fg-muted))' }}>
                Send to any address on Gnosis Chain.
              </p>
            </div>

            {/* Amount */}
            <div className="relative">
              <input
                type="number"
                value={withdrawAmount}
                onChange={e => {
                  // Typed by hand: no longer "Max", even if the same text comes back.
                  setMaxText(null)
                  setWithdrawAmount(e.target.value)
                }}
                placeholder="0.00"
                min="0"
                className="w-full rounded-lg border px-3 py-2 text-sm pr-20 focus:outline-none"
                style={{ backgroundColor: 'rgb(var(--bg))', color: 'rgb(var(--fg))' }}
              />
              <button
                onClick={fillMax}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[10px] font-semibold uppercase tracking-widest transition-colors"
                style={{ color: 'rgb(var(--accent))' }}
              >
                Max
              </button>
            </div>

            {/* Destination address */}
            <input
              type="text"
              value={withdrawTo}
              onChange={e => setWithdrawTo(e.target.value)}
              placeholder="Destination address (0x…)"
              className="w-full rounded-lg border px-3 py-2 text-sm font-mono focus:outline-none"
              style={{ backgroundColor: 'rgb(var(--bg))', color: 'rgb(var(--fg))' }}
            />

            <div className="flex gap-3">
              <button
                onClick={() => setShowWithdraw(false)}
                disabled={withdrawing}
                className="flex-1 px-4 py-2 rounded-lg text-sm font-semibold border transition-opacity disabled:opacity-40"
                style={{ color: 'rgb(var(--fg-muted))' }}
              >
                Cancel
              </button>
              <button
                onClick={withdraw}
                disabled={withdrawing || !withdrawAmount || !withdrawTo}
                className="flex-1 px-4 py-2 rounded-lg text-sm font-semibold disabled:opacity-40 transition-opacity"
                style={{
                  backgroundColor: withdrawDone ? 'rgba(74,222,128,0.15)' : 'rgb(var(--accent))',
                  color: withdrawDone ? '#4ade80' : '#fff',
                }}
              >
                {withdrawing ? 'Sending…' : withdrawDone ? 'Sent' : 'Withdraw'}
              </button>
            </div>

            {withdrawError && (
              <p className="text-xs" style={{ color: '#ef4444' }}>
                {withdrawError}
              </p>
            )}

            {withdrawDone && (
              <p className="text-xs" style={{ color: '#4ade80' }}>
                Withdraw complete.{' '}
                {withdrawTxHash && (
                  <a
                    href={`https://gnosisscan.io/tx/${withdrawTxHash}`}
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >
                    View transaction
                  </a>
                )}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
