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
  registerPendingWriter,
  setPayloadBackend,
  setStorageBackend,
  writePendingNow,
  type StorageBackend,
} from '@/lib/storage'
import { setPolicy } from '@/lib/policy'
import { setSignOutHandler } from '@/lib/session'
import { setAppTransport } from '@/lib/packages/transport'
import { setOrgApps } from '@/lib/packages/orgApps'
import { setSharedDrive } from '@/lib/sharedDrive'
import { fetchSession, fetchState, logout, sharedApi, writeState } from './api'
import { drivesDirty, flushDrives, startDrives } from './drives'
import { sharedDrive, type ProSharedDrive } from './sharedDrive'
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

/** How often an open desktop asks whether the shared drive has changed. */
const SHARED_POLL_MS = 5000
/** How long the desktop waits for the drive before booting without it. */
const SHARED_WAIT_MS = 4000

// Reported through the desktop's own alerts. Imported lazily: by the time
// anything is written the desktop has booted and the module is loaded.
const alert = async (title: string, text: string) => {
  const { useDesktop } = await import('@/store/desktop')
  void useDesktop.getState().showAlert('stop', title, text)
}

/**
 * Mount the shared drive, and keep asking what has changed for as long as
 * someone is looking at the page. It appears once the server has answered: a
 * drive that cannot be reached is no reason not to boot, and an empty folder
 * in its place would say the files were gone.
 */
async function mountSharedDrive() {
  let drive: ProSharedDrive | null = null
  let over = false
  const ask = async () => {
    if (drive) return drive.poll()
    const answer = await sharedApi.read(0)
    if (!answer.ok) {
      // Signed out, or not allowed it any more: asking again will not help.
      over = answer.status === 401 || answer.status === 403
      return
    }
    if (drive) return
    drive = sharedDrive(answer.value, {
      api: sharedApi,
      onFailure: (message) => void alert('Shared Drive', message),
    })
    setSharedDrive(drive)
  }
  registerPendingWriter(() => drive?.flush())
  window.addEventListener('beforeunload', (e) => {
    if (drive?.dirty()) e.preventDefault()
  })
  // One at a time: a slow answer must not have the next question behind it.
  let asking = false
  const tick = async () => {
    if (asking || over || document.visibilityState === 'hidden') return
    asking = true
    await ask().catch(() => undefined)
    asking = false
  }
  setInterval(() => void tick(), SHARED_POLL_MS)
  document.addEventListener('visibilitychange', () => void tick())
  await ask().catch(() => undefined)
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

  // Asked for beside the user's own records rather than after them.
  const access = session.policy.sharedDrive
  const { drives, allowOwnDrives } = session.policy
  const mounted = Promise.all([access === 'none' ? null : mountSharedDrive(), drives ? startDrives({ own: allowOwnDrives }) : null])
  if (drives) {
    registerPendingWriter(flushDrives)
    window.addEventListener('beforeunload', (e) => {
      if (drivesDirty()) e.preventDefault()
    })
  }

  if (session.policy.persist) {
    let state
    try {
      state = await fetchState()
    } catch (e) {
      showLogin((e as Error).message)
      return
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
      void writePendingNow().catch(() => undefined)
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
  // Shop can see (and an Administrator can deploy) the organisation's services.
  setAppTransport(appApi)
  setOrgApps(orgApps)

  // A slow drive appears when it has loaded; it does not hold up the desktop.
  await Promise.race([mounted, new Promise((done) => setTimeout(done, SHARED_WAIT_MS))])

  if (drives) {
    const { installDrives } = await import('./installDrives')
    installDrives()
  }

  // Before the desktop, so that a startup list or a pin can name it; and here
  // even when it is not allowed, to take back what an earlier session listed.
  // A build without it (WITH_BEANCONTAINER) holds none of its code.
  if (__BEANCONTAINER__) {
    const { installBeanContainer } = await import('./BeanContainer')
    installBeanContainer(session.policy.allowContainer)
  } else {
    const { BEANCONTAINER, listInApps } = await import('./appListing')
    listInApps(BEANCONTAINER, false)
  }
  // The same for the Organization window, which is for people with a role.
  if (session.user.capabilities.includes('directory.read')) {
    const { installOrganization } = await import('./Organization')
    installOrganization()
  } else {
    const { ORGANIZATION, listInApps } = await import('./appListing')
    listInApps(ORGANIZATION, false)
  }
  await import('../boot')
}

void boot()
