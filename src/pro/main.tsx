/*
 * The Pro edition's entry (`vite --mode pro`; `vite.config.ts` points
 * index.html here). The CSS order is the desktop's -- see `src/main.tsx` --
 * with the login screen's own sheet last.
 */
import '../styles/tokens.css'
import '../styles/reset.css'
import '../styles/widgets.css'
import '../styles/wm.css'
import '../styles/shell.css'
import './pro.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

// Only modules that read no stored record may be imported statically here:
// see `boot()` below. lib/storage, lib/policy and lib/session qualify.
import {
  kv,
  memoryBackend,
  memoryPayloadBackend,
  setPayloadBackend,
  setStorageBackend,
  writePendingNow,
  type StorageBackend,
} from '@/lib/storage'
import { setPolicy } from '@/lib/policy'
import { setSignOutHandler } from '@/lib/session'
import { setAppTransport } from '@/lib/packages/transport'
import { setOrgApps } from '@/lib/packages/orgApps'
import { fetchSession, fetchState, logout, writeState } from './api'
import { serverBackend } from './serverBackend'
import { serverPayloads } from './payloads'
import { Login } from './Login'
import { appApi } from './appApi'
import { orgApps } from './orgApps'

/** What `index.html`'s pre-paint script reads under Pro (vite.config.ts). */
const THEME_KEY = 'beanweb.pro.theme'
const SETTINGS_KEY = 'beanweb.settings.v1'

const root = document.getElementById('root')
if (!root) throw new Error('#root is missing from index.html')

function showLogin(error?: string) {
  createRoot(root!).render(
    <StrictMode>
      <Login error={error} />
    </StrictMode>,
  )
}

/**
 * Keep a copy of the theme in this browser, so the next visit paints the
 * user's theme before the server has answered. The theme is all it copies --
 * it says nothing about whose desktop this is.
 */
function mirrorTheme(inner: StorageBackend): StorageBackend {
  const copy = (raw: string | null) => {
    try {
      const theme = raw ? (JSON.parse(raw) as { theme?: unknown }).theme : undefined
      localStorage.setItem(THEME_KEY, JSON.stringify({ theme: theme === 'dark' ? 'dark' : 'light' }))
    } catch {
      /* Private mode: the light default paints first, which is harmless. */
    }
  }
  copy(inner.get(SETTINGS_KEY))
  return {
    ...inner,
    set: (key, value) => {
      inner.set(key, value)
      if (key === SETTINGS_KEY) copy(value)
    },
  }
}

/**
 * One page load is one user. Every store reads its record the moment its
 * module is evaluated, so the order here is the whole design: find out who is
 * signed in, fetch their records, install the backends the stores will read
 * from, and only then import the desktop. Signing out reloads the page rather
 * than trying to empty a dozen module singletons in place.
 */
async function boot() {
  let session
  try {
    session = await fetchSession()
  } catch (e) {
    showLogin((e as Error).message)
    return
  }
  if (!session) {
    showLogin()
    return
  }

  setPolicy({ user: session.user, ...session.policy })

  if (session.policy.persist) {
    let state
    try {
      state = await fetchState()
    } catch (e) {
      showLogin((e as Error).message)
      return
    }
    // Reported through the desktop's own alerts. Imported lazily: by the time
    // anything is written the desktop has booted and the module is loaded.
    const alert = async (title: string, text: string) => {
      const { useDesktop } = await import('@/store/desktop')
      void useDesktop.getState().showAlert('stop', title, text)
    }
    // One alert per cause, however many records it stops.
    const told = new Set<string>()
    const once = (cause: string, text: string) => {
      if (told.has(cause)) return
      told.add(cause)
      void alert('Not Saved', text)
    }
    const backend = serverBackend(state, {
      write: writeState,
      onConflict: () =>
        once(
          'conflict',
          'This desktop was changed in another tab or on another computer.\n\n' +
            'Your changes from now on will not be saved. Reload to pick up the latest version.',
        ),
      onError: (_key, message, permanent) => {
        if (permanent) once(message, message)
      },
    })
    setStorageBackend(mirrorTheme(backend))
    setPayloadBackend(serverPayloads)

    // A hidden tab may never come back: save what is pending now, the
    // stores' own debounces included. And a tab closed with anything unsaved
    // gets the browser's own "leave site?" -- checked only after the stores
    // have handed over what they were still holding, or an edit made in the
    // last quarter second would look saved and be lost without a word.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void kv.flush().catch(() => undefined)
    })
    window.addEventListener('beforeunload', (e) => {
      void writePendingNow()
      if (backend.dirty()) e.preventDefault()
    })
  } else {
    // An ephemeral session -- a public kiosk's guest -- starts from a fresh
    // disk on every load and leaves nothing behind, here or on the server.
    setStorageBackend(memoryBackend())
    setPayloadBackend(memoryPayloadBackend())
  }

  setSignOutHandler(async () => {
    await logout()
    window.location.reload()
  })

  // Pro apps: a package's bw.api goes to the server's gateway, and Coffee
  // Shop can see (and an admin can deploy) the organisation's services.
  setAppTransport(appApi)
  setOrgApps(orgApps)

  await import('../boot')
}

void boot()
