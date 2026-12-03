import { useEffect, useRef, useState, type FormEvent } from 'react'

import { AlertIcon, LeafIcon } from '@/lib/icons'
import { Button, TextControl } from '@/widgets/controls'

import { discoverProvider, fetchProviders, type ProviderInfo } from './api'
import { AutoButton, STEPS } from './authKinds'
import { useDragWindow } from './useDragWindow'

/**
 * The Pro edition's login screen: who you are, before there is a desktop.
 *
 * A replica window like the parked Shut Down one (`shell/Shutdown.tsx`), and
 * for the same reasons -- there is no window manager yet to manage it, so it
 * reuses the real `.b-window-*` classes to stay identical to every window that
 * follows. It imports no store: nothing may read a record before the server
 * has said whose records they are.
 *
 * **Two steps, name first.** The first asks only for a name; the server says
 * which provider that name signs in with (`POST /auth/discover`), and the
 * second step is that provider's: a password box for a local account, or
 * straight off to the identity provider with the name passed along. Nobody
 * has to know which button is theirs, and a company can move people from
 * local accounts to SSO without the screen changing. A guest provider is not
 * a name and stays a button under the first step.
 *
 * It moves like any window: drag the tab or the border (`useDragWindow`).
 * Escape on the second step goes back to the first, as Cancel would.
 *
 * A failed redirect sign-in comes back as `?login_error=…`, which is shown
 * once and taken off the address so a reload does not show it again.
 */
type Step = { stage: 'name' } | { stage: 'auth'; provider: ProviderInfo; username: string }

export function Login({ error: initialError }: { error?: string }) {
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null)
  const [error, setError] = useState(() => initialError ?? takeLoginError())
  const [step, setStep] = useState<Step>({ stage: 'name' })
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  // A password is being checked: no way back to the first step until it
  // settles (StepProps.onPending says why).
  const [pending, setPending] = useState(false)
  const windowRef = useRef<HTMLDivElement>(null)
  useDragWindow(windowRef)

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

  const askers = providers?.filter((p) => p.kind !== 'auto') ?? []
  const guests = providers?.filter((p) => p.kind === 'auto') ?? []
  // Only an identity provider takes an email address; a local name never does.
  const nameLabel = askers.some((p) => p.kind === 'redirect') ? 'Name or email' : 'Name'

  const next = async (e: FormEvent) => {
    e.preventDefault()
    const name = username.trim()
    if (!name) return
    setBusy(true)
    try {
      const provider = await discoverProvider(name)
      setError(undefined)
      setStep({ stage: 'auth', provider, username: name })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const back = () => {
    if (pending) return
    setError(undefined)
    setStep({ stage: 'name' })
  }

  let status: string
  if (providers === null) status = 'Contacting the server…'
  else if (!providers.length) status = 'There is no way to log in to this BeanWeb yet. Ask whoever runs it to set one up.'
  else if (step.stage === 'auth') status = ''
  else status = askers.length ? 'Log in to your desktop.' : 'Choose how to continue.'

  const Second = step.stage === 'auth' ? STEPS[step.provider.kind as keyof typeof STEPS] : null

  return (
    <div className="b-shutdown pro-login">
      <div
        ref={windowRef}
        className="b-window b-window--active b-window--front b-shutdown-window pro-login-window"
        role="dialog"
        aria-modal="true"
        aria-label="Log In"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && step.stage === 'auth' && !pending) {
            e.preventDefault()
            back()
          }
        }}
      >
        <div className="b-window-tabrow">
          <div className="b-window-tab">
            <span className="b-window-title">BeanWeb Pro</span>
          </div>
        </div>
        <div className="b-window-frame">
          <div className="b-window-content pro-login-content">
            <header className="pro-login-hero">
              <LeafIcon size={48} />
              <div>
                <h1 className="pro-login-title">BeanWeb</h1>
                <p className="pro-login-host">{window.location.hostname}</p>
              </div>
            </header>

            <div className="pro-login-main">
              {status && <p className="pro-login-status">{status}</p>}

              {step.stage === 'auth' && (
                <div className="pro-login-who">
                  <span className="pro-login-who-label">Logging in as</span>
                  <strong className="pro-login-who-name">{step.username}</strong>
                  <button type="button" className="pro-login-link" onClick={back} disabled={pending}>
                    Not you?
                  </button>
                </div>
              )}

              {error && (
                <div className="pro-login-error" role="alert">
                  <AlertIcon kind="stop" size={20} />
                  <span>{error}</span>
                </div>
              )}

              {step.stage === 'name' && askers.length > 0 && (
                <form className="pro-login-form" onSubmit={next} aria-label="Log In">
                  <label className="pro-login-field">
                    <span>{nameLabel}</span>
                    <TextControl
                      value={username}
                      autoComplete="username"
                      autoCapitalize="off"
                      spellCheck={false}
                      autoFocus
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  <div className="pro-login-actions">
                    <Button type="submit" isDefault disabled={busy || !username.trim()}>
                      {busy ? 'Checking…' : 'Next'}
                    </Button>
                  </div>
                </form>
              )}

              {step.stage === 'name' && guests.length > 0 && (
                <div className="pro-login-providers">
                  {askers.length > 0 && <div className="pro-login-or">or</div>}
                  {guests.map((p) => (
                    <AutoButton
                      key={p.id}
                      provider={p}
                      onSignedIn={() => window.location.reload()}
                      onError={setError}
                    />
                  ))}
                </div>
              )}

              {step.stage === 'auth' && Second && (
                <Second
                  provider={step.provider}
                  username={step.username}
                  onSignedIn={() => window.location.reload()}
                  onError={setError}
                  onBack={back}
                  onPending={setPending}
                />
              )}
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
