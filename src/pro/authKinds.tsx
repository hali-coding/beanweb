import { useEffect, useState, type ComponentType, type FormEvent } from 'react'

import { Button, TextControl } from '@/widgets/controls'
import { loginInPlace, loginUrl, navigation, type ProviderInfo } from './api'

/**
 * How the login screen offers each *kind* of sign-in provider. The server
 * decides which providers exist, what they are called, and -- once a name
 * has been typed -- which one that name uses (`POST /auth/discover`). This
 * decides what a person then does with it. A new provider of an existing kind
 * -- another OIDC issuer, say -- needs nothing here. A new kind needs one
 * component.
 *
 * - `credentials` (local accounts, later LDAP) is the second step: a password
 *   for the name already given.
 * - `redirect` (OIDC: Okta, Entra, Google, Keycloak) is a second step too, a
 *   short one: it leaves for the identity provider at once, passing the name
 *   on as `login_hint` so it is not asked for twice.
 * - `auto` needs nothing from the person -- a kiosk's guest session -- so it
 *   is never a second step. When it is the only provider the server signs
 *   visitors in without this screen ever showing; beside others it is a button
 *   under the first step.
 */
export interface StepProps {
  provider: ProviderInfo
  /** The name typed in the first step. */
  username: string
  /** A sign-in that did not leave the page worked: reload onto the desktop. */
  onSignedIn: () => void
  onError: (message: string) => void
  /** Back to the first step, to use another name. */
  onBack: () => void
  /**
   * A sign-in request is in flight. Login blocks every way back to the first
   * step until it settles: going back does not cancel the request, and a
   * success that lands afterwards sets the session cookie and reloads into
   * the desktop of the name the person just walked away from.
   */
  onPending: (pending: boolean) => void
}

function PasswordStep({ provider, username, onSignedIn, onError, onBack, onPending }: StepProps) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    onPending(true)
    const result = await loginInPlace(provider.id, { username, password }).catch((err: Error) => ({
      ok: false as const,
      message: err.message,
    }))
    setBusy(false)
    onPending(false)
    if (result.ok) onSignedIn()
    else {
      setPassword('')
      onError(result.message)
    }
  }

  return (
    <form className="pro-login-form" onSubmit={submit} aria-label={`Log in as ${username}`}>
      {/* For password managers: the name this password belongs to. */}
      <input className="pro-login-hidden" type="text" autoComplete="username" value={username} readOnly tabIndex={-1} aria-hidden />
      <label className="pro-login-field">
        <span>Password</span>
        <TextControl
          type="password"
          value={password}
          autoComplete="current-password"
          autoFocus
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <div className="pro-login-actions">
        <Button onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button type="submit" isDefault disabled={busy || !password}>
          {busy ? 'Logging In…' : provider.label}
        </Button>
      </div>
    </form>
  )
}

function RedirectStep({ provider, username }: StepProps) {
  useEffect(() => {
    navigation.assign(loginUrl(provider.id, username))
  }, [provider.id, username])
  const name = provider.label.replace(/^Log in with /, '')
  return <p className="pro-login-status">Taking you to {name}…</p>
}

export const STEPS: Record<'credentials' | 'redirect', ComponentType<StepProps>> = {
  credentials: PasswordStep,
  redirect: RedirectStep,
}

/** A provider of kind `auto`, offered beside the first step. */
export function AutoButton({
  provider,
  onSignedIn,
  onError,
}: {
  provider: ProviderInfo
  onSignedIn: () => void
  onError: (message: string) => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      className="pro-login-wide"
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        const result = await loginInPlace(provider.id).catch((e: Error) => ({ ok: false as const, message: e.message }))
        setBusy(false)
        if (result.ok) onSignedIn()
        else onError(result.message)
      }}
    >
      {provider.label}
    </Button>
  )
}
