/**
 * Money amounts as the user types them → the token's smallest unit, exactly.
 * No floating point: `0.29 * 1e8` is 28999999.999999996, and a withdraw built
 * on it sends less than was typed.
 */

/**
 * "1", "1.5", ".5", "1." → the amount in smallest units (`decimals` after the
 * point). Null for anything that is not a plain positive decimal number, and
 * for more decimals than the token has — never rounded silently.
 */
export function parseTokenAmount(text: string, decimals: number): bigint | null {
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text.trim())

  if (!match) return null
  const whole = match[1] ?? ''
  const fraction = match[2] ?? ''

  if (!whole && !fraction) return null

  if (fraction.length > decimals) return null

  return BigInt((whole || '0') + fraction.padEnd(decimals, '0'))
}

/**
 * Ask `read` every `intervalMs` until `done` accepts what it returned, or
 * `timeoutMs` have passed. True when it was accepted. A failed read counts as
 * "not yet" — the next one may work.
 */
export async function waitUntil<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  opts: { intervalMs: number; timeoutMs: number; sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const sleep = opts.sleep ?? (async (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))

  for (let waited = 0; ; waited += opts.intervalMs) {
    try {
      if (done(await read())) return true
    } catch {
      // not yet
    }

    if (waited >= opts.timeoutMs) return false
    await sleep(opts.intervalMs)
  }
}
