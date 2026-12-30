/**
 * The key the dashboard sends with every call to Nook's server.
 *
 * Nook opens the dashboard at `/dashboard/?v=<key>`. The key used to stay in
 * the address bar for good: in the browser's history, in a bookmark, in a
 * synced tab list, on a shared screen. Now it is taken out of the address on
 * arrival and kept for this tab only (sessionStorage), so a reload still
 * works. A tab opened without a key (a bookmark made afterwards, a typed
 * address) has none and says how to open Nook properly.
 */

export const API_KEY_STORAGE = 'nook.apiKey.v1'

type KeyStorage = Pick<Storage, 'getItem' | 'setItem'>

export interface TakenApiKey {
  apiKey: string | null
  /**
   * The address's query without the key ('' or '?other=…'), when the key was
   * in it and the address must be rewritten. Null: nothing to rewrite.
   */
  cleanedSearch: string | null
}

export function takeApiKey(search: string, storage: KeyStorage | null, fallback?: string | null): TakenApiKey {
  const params = new URLSearchParams(search)
  const fromAddress = params.get('v')

  if (fromAddress !== null) {
    // Everything else in the query stays (?contact=… of a contact link).
    params.delete('v')
    const rest = params.toString()
    const cleanedSearch = rest ? `?${rest}` : ''

    // An empty ?v= is no key; the address is cleaned all the same.
    if (fromAddress) {
      try {
        storage?.setItem(API_KEY_STORAGE, fromAddress)
      } catch {
        // Storage refused (a private window can): the key still works until a reload.
      }

      return { apiKey: fromAddress, cleanedSearch }
    }

    return { apiKey: read(storage) ?? fallback ?? null, cleanedSearch }
  }

  return { apiKey: read(storage) ?? fallback ?? null, cleanedSearch: null }
}

function read(storage: KeyStorage | null): string | null {
  try {
    return storage?.getItem(API_KEY_STORAGE) || null
  } catch {
    return null
  }
}
