// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { setActiveIdentity } from './active-identity'
import { addContact } from './storage'
import type { NookContact } from './types'

const ME = '0x' + 'ab'.repeat(20)
const contact = (id: string): NookContact =>
  ({ id, nickname: 'x', walletPublicKey: '', beePublicKey: '', source: 'share-link', addedAt: 1 }) as NookContact

describe('addContact', () => {
  beforeEach(() => {
    localStorage.clear()
    setActiveIdentity(ME)
  })
  afterEach(() => setActiveIdentity(null))

  it('refuses your own Nook address, whatever its letter case', () => {
    expect(() => addContact([], contact(ME.toUpperCase().replace('0X', '0x')))).toThrow(/your own Nook address/)
  })

  it('adds anyone else', () => {
    expect(addContact([], contact('0x' + 'cd'.repeat(20)))).toHaveLength(1)
  })
})
