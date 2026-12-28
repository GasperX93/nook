import { describe, expect, it } from 'vitest'

import { API_KEY_STORAGE, takeApiKey } from './api-key'

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))

  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  }
}

describe('takeApiKey', () => {
  it('takes the key from the address, keeps it for the tab, and asks for a clean address', () => {
    const storage = memoryStorage()

    expect(takeApiKey('?v=KEY1', storage)).toEqual({ apiKey: 'KEY1', cleanedSearch: '' })
    expect(storage.data.get(API_KEY_STORAGE)).toBe('KEY1')
  })

  it('a reload (no key in the address any more) finds it again', () => {
    const storage = memoryStorage({ [API_KEY_STORAGE]: 'KEY1' })

    expect(takeApiKey('', storage)).toEqual({ apiKey: 'KEY1', cleanedSearch: null })
  })

  it('keeps the rest of the query: a contact link still arrives', () => {
    const storage = memoryStorage()
    const taken = takeApiKey('?v=KEY1&contact=nook%3A%2F%2Fcontact%3Fname%3DA%26b%3D1', storage)

    expect(taken.apiKey).toBe('KEY1')
    expect(taken.cleanedSearch).toBe('?contact=nook%3A%2F%2Fcontact%3Fname%3DA%26b%3D1')
    expect(new URLSearchParams(taken.cleanedSearch ?? '').get('contact')).toBe('nook://contact?name=A&b=1')
  })

  // Nook opened again, or an old bookmark: the address wins over what the tab had.
  it('a key in the address replaces the one the tab had', () => {
    const storage = memoryStorage({ [API_KEY_STORAGE]: 'OLD' })

    expect(takeApiKey('?v=NEW', storage).apiKey).toBe('NEW')
    expect(storage.data.get(API_KEY_STORAGE)).toBe('NEW')
  })

  it('a tab opened without a key has none', () => {
    expect(takeApiKey('', memoryStorage())).toEqual({ apiKey: null, cleanedSearch: null })
    expect(takeApiKey('?tab=network', memoryStorage())).toEqual({ apiKey: null, cleanedSearch: null })
  })

  it('an empty ?v= is not a key, and is still taken out of the address', () => {
    const storage = memoryStorage({ [API_KEY_STORAGE]: 'KEPT' })

    expect(takeApiKey('?v=', storage)).toEqual({ apiKey: 'KEPT', cleanedSearch: '' })
    expect(takeApiKey('?v=&x=1', memoryStorage())).toEqual({ apiKey: null, cleanedSearch: '?x=1' })
  })

  it('falls back to the development key only when there is no other', () => {
    expect(takeApiKey('', memoryStorage(), 'DEV').apiKey).toBe('DEV')
    expect(takeApiKey('?v=KEY1', memoryStorage(), 'DEV').apiKey).toBe('KEY1')
    expect(takeApiKey('', memoryStorage({ [API_KEY_STORAGE]: 'TAB' }), 'DEV').apiKey).toBe('TAB')
  })

  it('works when the browser refuses storage (the key lasts until a reload)', () => {
    const refusing = {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('denied')
      },
    }

    expect(takeApiKey('?v=KEY1', refusing)).toEqual({ apiKey: 'KEY1', cleanedSearch: '' })
    expect(takeApiKey('', refusing)).toEqual({ apiKey: null, cleanedSearch: null })
    expect(takeApiKey('?v=KEY1', null).apiKey).toBe('KEY1')
  })
})
