import { useEffect, useState } from 'react'

import { fetchProviders, type ProviderInfo } from './api'
import { KINDS } from './authKinds'

/**
 * The Pro edition's login screen: who you are, before there is a desktop.
 *
 * A replica window like the parked Shut Down one (`shell/Shutdown.tsx`), and
 * for the same reasons -- there is no window manager yet to manage it, so it
 * reuses the real `.b-window-*` classes to stay identical to every window that
 * follows. It imports no store: nothing may read a record before the server
 * has said whose records they are.
 *
 * A failed redirect sign-in comes back as `?login_error=…`, which is shown
 * once and taken off the address so a reload does not show it again.
 */
export function Login({ error: initialError }: { error?: string }) {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null)
  const [error, setError] = useState(() => initialError ?? takeLoginError())

  useEffect(() => {
    let live = true
    fetchProviders()
      .then((list) => live && setProviders(list))
      .catch((e: Error) => {
        if (!live) return
        setProviders([])
        setError(e.message)
      })
    return () => {
      live = false
    }
  }, [])

  return (
    <div className="b-shutdown pro-login">
      <div
        className="b-window b-window--active b-window--front b-shutdown-window"
        role="dialog"
        aria-modal="true"
        aria-label="Log In"
      >
        <div className="b-window-tabrow">
          <div className="b-window-tab">
            <span className="b-window-title">Welcome to BeanWeb</span>
          </div>
        </div>
        <div className="b-window-frame">
          <div className="b-window-content">
            <div className="b-shutdown-body bevel-thin-sunken">
              <div className="b-shutdown-gutter" />
              <div className="b-shutdown-main pro-login-main">
                <p className="b-shutdown-text">
                  {providers === null
                    ? 'Contacting the server…'
                    : providers.length
                      ? 'Log in to your desktop.'
                      : 'There is no way to log in to this BeanWeb yet.'}
                </p>
                {error && (
                  <p className="pro-login-error" role="alert">
                    {error}
                  </p>
                )}
                {providers && providers.length > 0 && (
                  <div className="pro-login-providers">
                    {providers.map((p) => {
                      const Kind = KINDS[p.kind]
                      return (
                        <Kind
                          key={p.id}
                          provider={p}
                          onSignedIn={() => window.location.reload()}
                          onError={setError}
                        />
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function takeLoginError(): string | undefined {
  const url = new URL(window.location.href)
  const message = url.searchParams.get('login_error')
  if (message === null) return undefined
  url.searchParams.delete('login_error')
  window.history.replaceState(null, '', url.pathname + url.search + url.hash)
  return message || 'Logging in did not work.'
}
