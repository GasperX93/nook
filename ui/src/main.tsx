import { RainbowKitProvider, darkTheme } from '@rainbow-me/rainbowkit'
import '@rainbow-me/rainbowkit/styles.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { WagmiProvider } from 'wagmi'
import App from './App'
import { OpenFromNook } from './components/OpenFromNook'
import './index.css'
import { takeApiKey } from './lib/api-key'
import { useAppStore } from './store/app'
import { wagmiConfig } from './wagmi'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 5_000,
    },
  },
})

// The API key arrives in the address (?v=…), put there by Nook when it opens
// the dashboard. It is taken out of the address at once and kept for this tab
// (lib/api-key.ts). VITE_API_KEY: local development without the Electron wrapper.
function tabStorage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

const { apiKey, cleanedSearch } = takeApiKey(window.location.search, tabStorage(), import.meta.env.VITE_API_KEY)

if (cleanedSearch !== null) {
  // replaceState: the address with the key does not stay in the tab's history either.
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${cleanedSearch}${window.location.hash}`,
  )
}

if (apiKey) {
  useAppStore.getState().setApiKey(apiKey)
}

const container = document.getElementById('root')!

createRoot(container).render(
  <React.StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={darkTheme({ accentColor: '#262a36', accentColorForeground: '#f0f4f8' })}>
          <HashRouter>{apiKey ? <App /> : <OpenFromNook />}</HashRouter>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>,
)
