import { getActiveIdentity, nsKey } from './active-identity'
import { contactDataChanged } from './backup-signal'
import { clearInviteAccepted, clearInviteSent } from './contact-state'
import type { NookContact } from './types'

/**
 * localStorage-backed persistence for swarm-notify state.
 *
 * Keys:
 *   nook-contacts-v2:<derivedAddr>         → JSON array of NookContact (per-identity)
 *   nook-identity-published:<ethAddress>   → "true" if user has published their identity
 *   nook-onboarding-publish-dismissed      → "true" if user dismissed the publish hint
 *
 * Contacts are namespaced by the active derived identity (nsKey) so different
 * wallets don't share a contact list. identity-published is already per-address
 * and onboarding-dismissed is global UI state, so neither is namespaced.
 *
 * NOTE: per-origin. When #47 (port-independent persistence) lands, swap this
 * implementation but keep the same exported surface so call sites don't change.
 *
 * v2 schema is a clean break from the original (overlay-bearing) v1. We never
 * shipped v1 to users so no migration needed.
 */

const CONTACTS_KEY = 'nook-contacts-v2'
const IDENTITY_PUBLISHED_PREFIX = 'nook-identity-published:'
const ONBOARDING_DISMISSED_KEY = 'nook-onboarding-publish-dismissed'

export function loadContacts(): NookContact[] {
  try {
    const raw = localStorage.getItem(nsKey(CONTACTS_KEY))

    if (!raw) return []
    const data = JSON.parse(raw) as NookContact[]

    return Array.isArray(data) ? data : []
  } catch {
    // Corrupt JSON or storage error — start fresh rather than crash
    return []
  }
}

export function saveContacts(contacts: NookContact[]): void {
  localStorage.setItem(nsKey(CONTACTS_KEY), JSON.stringify(contacts))
  contactDataChanged()
}

/** Add a contact. Throws if a contact with the same id already exists. */
export function addContact(contacts: NookContact[], next: NookContact): NookContact[] {
  const id = next.id.toLowerCase()

  // Whatever the route: never a contact (and so never an invitation) to yourself.
  if (id === getActiveIdentity()?.toLowerCase()) throw new Error('This is your own Nook address.')
  const exists = contacts.some(c => c.id.toLowerCase() === id)

  if (exists) {
    throw new Error(`Contact already exists: ${id}`)
  }
  const updated = [...contacts, { ...next, id }]

  saveContacts(updated)

  return updated
}

/** Rename a contact (display nickname only) by id (case-insensitive). */
export function renameContact(contacts: NookContact[], id: string, nickname: string): NookContact[] {
  const updated = contacts.map(c => (c.id.toLowerCase() === id.toLowerCase() ? { ...c, nickname } : c))

  saveContacts(updated)

  return updated
}

/**
 * Update a contact's public keys after a fresh identity resolution. Keys go
 * stale when the contact reinstalls: the wallet-derived id survives but the
 * bee node key is regenerated, so grants against the cached key are dead.
 */
export function updateContactKeys(
  contacts: NookContact[],
  id: string,
  keys: { walletPublicKey: string; beePublicKey: string },
): NookContact[] {
  const updated = contacts.map(c => {
    if (c.id.toLowerCase() !== id.toLowerCase()) return c
    // Remember the superseded node key so existing grants against it can be
    // labeled as this person's OLD key instead of an unknown stranger.
    const previous =
      c.beePublicKey && c.beePublicKey !== keys.beePublicKey
        ? [...(c.previousBeeKeys ?? []), c.beePublicKey]
        : c.previousBeeKeys

    return { ...c, ...keys, ...(previous?.length ? { previousBeeKeys: previous } : {}) }
  })

  saveContacts(updated)

  return updated
}

/** Remove a contact by id (case-insensitive). */
export function removeContact(contacts: NookContact[], id: string): NookContact[] {
  const updated = contacts.filter(c => c.id.toLowerCase() !== id.toLowerCase())

  saveContacts(updated)
  // A re-added contact must start over at "not connected" so the invite (and
  // its on-chain ping) fires again (R3b-3).
  clearInviteSent(id)
  clearInviteAccepted(id)

  return updated
}

export function isIdentityPublished(ethAddress: string): boolean {
  return localStorage.getItem(IDENTITY_PUBLISHED_PREFIX + ethAddress.toLowerCase()) === 'true'
}

export function markIdentityPublished(ethAddress: string): void {
  localStorage.setItem(IDENTITY_PUBLISHED_PREFIX + ethAddress.toLowerCase(), 'true')
}

export function clearIdentityPublished(ethAddress: string): void {
  localStorage.removeItem(IDENTITY_PUBLISHED_PREFIX + ethAddress.toLowerCase())
}

/**
 * The reserve batch the identity was last stored with. When the reserve is
 * replaced, the identity is stored again with the new one — otherwise it
 * disappears from the network when the old reserve runs out.
 */
const IDENTITY_STAMP_PREFIX = 'nook.identityStamp.'

export function getIdentityStamp(ethAddress: string): string | null {
  return localStorage.getItem(IDENTITY_STAMP_PREFIX + ethAddress.toLowerCase())
}

export function setIdentityStamp(ethAddress: string, batchId: string): void {
  localStorage.setItem(IDENTITY_STAMP_PREFIX + ethAddress.toLowerCase(), batchId.toLowerCase())
}

export function isOnboardingDismissed(): boolean {
  return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === 'true'
}

export function markOnboardingDismissed(): void {
  localStorage.setItem(ONBOARDING_DISMISSED_KEY, 'true')
}
