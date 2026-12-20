import { getActState, setActState } from './drive-data'

/**
 * The app keeps each encrypted drive's latest ACT history ("head") and is the
 * only one that moves it.
 *
 * Bee (pkg/accesscontrol; line numbers are v2.8.3's): only grantee changes write a new history —
 * an encrypted upload given a history returns that same history
 * (controller.go:86-93). A grantee change built on an older head forks the
 * chain and the other branch's grant is lost. The dashboard used to carry the
 * head in React state and write back whatever an upload returned, so a grant
 * made while an upload ran was undone when the upload finished; two browsers
 * could fork it too.
 *
 * So every head writer runs here, one at a time per drive, on the head the
 * app stores — a head a browser sends is used only when the app has none yet
 * (a drive from before this). Grantee changes are also spaced ≥1.1 s apart:
 * Bee up to 2.8.3 refused a second change to the same history within one
 * second (controller.go:101-102); 2.8.4 no longer does, the gap is harmless.
 *
 * Bee 2.8.4 (#5744) gives every new ACT a nonce. An ACT from before has none,
 * and the first grantee change on it — an add too, not only a revoke — makes a
 * new key (controller.go UpdateHandler: `len(removeList) != 0 || actNonce == 0`).
 * Files uploaded before stay under the old key, so that change is recorded as a
 * key change (`keyRotated`) and the drive gets re-published. Bee does not say
 * which kind a history is; the app marks the ones it has seen made or changed
 * on 2.8.4 (`actNonced`). No mark = from before.
 */

export interface ActBee {
  createGrantees(stampId: string, grantees: string[], historyRef?: string): Promise<{ ref: string; historyRef: string }>
  patchGrantees(
    stampId: string,
    granteeRef: string,
    historyRef: string,
    add?: string[],
    revoke?: string[],
  ): Promise<{ ref: string; historyRef: string }>
  listGrantees(granteeRef: string): Promise<string[]>
  /** ACT-encrypted /bytes upload, pushed directly (never deferred). */
  uploadActBytes(stampId: string, data: Buffer, historyRef?: string): Promise<{ reference: string; historyRef: string }>
}

/** What a grantee change gives back; `keyRotated` = files uploaded before need a re-publish. */
export interface AccessResult {
  ref: string
  historyRef: string
  keyRotated: boolean
}

const SAME_SECOND_GAP_MS = 1100
/** Heads a revoke left behind, kept to spot uploads that finished after it (drive-data.ts flagsRetiredHead). */
const MAX_RETIRED = 50

const queues = new Map<string, Promise<unknown>>()
const lastGranteeChange = new Map<string, number>()

async function withDriveLock<T>(batch: string, task: () => Promise<T>): Promise<T> {
  const tail = queues.get(batch) ?? Promise.resolve()
  const run = tail.then(task, task)

  queues.set(
    batch,
    run.catch((): undefined => undefined),
  )

  return run
}

async function waitSameSecondGap(batch: string): Promise<void> {
  const wait = (lastGranteeChange.get(batch) ?? 0) + SAME_SECOND_GAP_MS - Date.now()

  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
}

function stored(batch: string): {
  head?: string
  granteeRef?: string
  heads?: string[]
  retired?: string[]
  nonced: boolean
} {
  const meta = getActState(batch) ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)

  return {
    head: str(meta.actHistoryRef),
    granteeRef: str(meta.granteeRef),
    heads: strings(meta.headsSinceRotation),
    retired: strings(meta.retiredHeads),
    nonced: meta.actNonced === true,
  }
}

/**
 * Records the head a grantee change produced; a key change retires every head
 * of the old key. After any change on Bee 2.8.4 the ACT has a nonce.
 */
function recordGranteeChange(batch: string, before: string | undefined, ref: string, head: string, rotated: boolean) {
  const { heads, retired } = stored(batch)
  // Unknown history (a drive from before this): only the head we started from is known.
  const sinceRotation = heads ?? (before ? [before] : [])

  setActState(batch, {
    actHistoryRef: head,
    granteeRef: ref,
    actNonced: true,
    ...(rotated
      ? {
          keyRotated: true,
          headsSinceRotation: [head],
          retiredHeads: [...(retired ?? []), ...sinceRotation].slice(-MAX_RETIRED),
        }
      : { headsSinceRotation: [...sinceRotation, head] }),
  })
  lastGranteeChange.set(batch, Date.now())
}

/** Grant access. Builds on the stored list and head; the browser's are only a fallback for old drives. */
export async function grantAccess(
  bee: ActBee,
  batch: string,
  grantees: string[],
  client: { historyRef?: string; granteeRef?: string },
): Promise<AccessResult> {
  return withDriveLock(batch, async () => {
    await waitSameSecondGap(batch)
    const own = stored(batch)
    const head = own.head ?? client.historyRef
    const granteeRef = own.granteeRef ?? client.granteeRef
    // A history from before Bee 2.8.4 gets a new key on this change (see top).
    const keyRotated = Boolean(head) && !own.nonced
    // A list already exists → add to it; a second list on the same history would fork who has access.
    const result =
      granteeRef && head
        ? await bee.patchGrantees(batch, granteeRef, head, grantees)
        : await bee.createGrantees(batch, grantees, head)

    recordGranteeChange(batch, head, result.ref, result.historyRef, keyRotated)

    return { ...result, keyRotated }
  })
}

/**
 * Add or remove access on the existing list. A removal makes a new key for the
 * drive, and so does any change to a history from before Bee 2.8.4 (keyRotated).
 */
export async function changeAccess(
  bee: ActBee,
  batch: string,
  change: { add?: string[]; revoke?: string[] },
  client: { historyRef?: string; granteeRef?: string },
): Promise<AccessResult> {
  return withDriveLock(batch, async () => {
    await waitSameSecondGap(batch)
    const own = stored(batch)
    const head = own.head ?? client.historyRef
    const granteeRef = own.granteeRef ?? client.granteeRef

    if (!head || !granteeRef) throw new Error('This drive has no access list yet')
    const keyRotated = Boolean(change.revoke?.length) || !own.nonced
    const result = await bee.patchGrantees(batch, granteeRef, head, change.add, change.revoke)

    recordGranteeChange(batch, head, result.ref, result.historyRef, keyRotated)

    return { ...result, keyRotated }
  })
}

/**
 * The drive's head for an encrypted upload or the shared file list. A drive
 * that has none gets one here, once, from a tiny encrypted upload — two
 * browsers starting a drive's first upload at once used to create two
 * histories with two keys. Call only once the drive is usable (Bee answers
 * 422 before that).
 */
export async function driveHead(bee: ActBee, batch: string, clientHistoryRef?: string): Promise<string> {
  return withDriveLock(batch, async () => {
    const own = stored(batch)

    if (own.head) return own.head

    // A drive from before this that the app hasn't learned yet: uploads don't
    // move the head, so use the browser's without adopting it.
    if (clientHistoryRef) return clientHistoryRef
    const { historyRef } = await bee.uploadActBytes(batch, Buffer.from('nook', 'utf-8'))

    if (!historyRef) throw new Error('Bee returned no ACT history')
    setActState(batch, { actHistoryRef: historyRef, headsSinceRotation: [historyRef], actNonced: true })

    return historyRef
  })
}

/** Encrypt the shared file list under the stored head (waits for any grant in progress). */
export async function uploadActMetadata(
  bee: ActBee,
  batch: string,
  data: Buffer,
  clientHistoryRef?: string,
): Promise<{ reference: string; historyRef: string }> {
  return withDriveLock(batch, async () => {
    const own = stored(batch)
    const result = await bee.uploadActBytes(batch, data, own.head ?? clientHistoryRef)

    // First ACT use of a drive from before this: whatever Bee settled on is the head now.
    // Without a browser history Bee made a new one just now, so it has a nonce.
    if (!own.head && result.historyRef) {
      setActState(batch, { actHistoryRef: result.historyRef, ...(clientHistoryRef ? {} : { actNonced: true }) })
    }

    return result
  })
}

/** Tests only. */
export function resetActHeadState(): void {
  queues.clear()
  lastGranteeChange.clear()
}
