/**
 * Checks on what a caller sends, before it is used in a file, a URL to Bee or
 * a payment. Callers hold the API key, so these are not a security boundary
 * on their own — they turn a malformed request into a clear 400 instead of a
 * 500, a damaged config file, or a request to a Bee route nobody meant.
 */

/** `{…}` — not null, not an array, not a string. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const HEX = /^[0-9a-f]+$/i

/** A postage batch id: 32 bytes of hex, no prefix. */
export function isBatchId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && HEX.test(value)
}

/**
 * A Swarm reference as Bee prints it: 32 bytes, 64 (encrypted), or 81 bytes
 * (an ACT reference since Bee 2.8.4, #5744).
 */
export function isSwarmReference(value: unknown): value is string {
  return typeof value === 'string' && [64, 128, 162].includes(value.length) && HEX.test(value)
}

/** A whole amount in the token's smallest unit, as a decimal string, above zero. */
export function isPositiveAmount(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}$/.test(value) && BigInt(value) > BigInt(0)
}

/** A batch depth Bee accepts (17 is its minimum; the field is one byte on chain). */
export function isBatchDepth(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 17 && value <= 255
}

/**
 * A path inside a collection, safe to append to a Bee URL: no `.` or `..`
 * part (fetch would resolve those and leave the collection). Every part is
 * percent-encoded by the caller, so any other character is harmless.
 */
export function isCollectionPath(value: unknown): value is string {
  if (typeof value !== 'string') return false

  return value.split('/').every(part => part !== '.' && part !== '..')
}
