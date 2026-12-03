import { useState, type ComponentType, type FormEvent } from 'react'

import { Button, TextControl } from '@/widgets/controls'
import { loginInPlace, loginUrl, type ProviderInfo, type ProviderKind } from './api'

/**
 * How the login screen offers each *kind* of sign-in provider. The server
 * decides which providers exist and what they are called; this decides what a
 * person does with one. A new provider of an existing kind -- another OIDC
 * issuer, say -- needs nothing here. A new kind needs one component.
 *
 * - `redirect` leaves the page for an identity provider (OIDC: Okta, Entra,
 *   Google, Keycloak) and comes back signed in.
 * - `credentials` is a form posted to the server (a local user database, LDAP).
 *   No provider of this kind ships yet; the form is here so adding one is a
 *   server change only.
 * - `auto` needs nothing from the person -- a kiosk's guest session. When it is
 *   the only provider the server signs visitors in without this screen ever
 *   showing; beside others it is a button.
 */
export interface KindProps {
  provider: ProviderInfo
  /** A sign-in that did not leave the page worked: reload onto the desktop. */
  onSignedIn: () => void
  onError: (message: string) => void
}

function RedirectKind({ provider }: KindProps) {
  return <Button onClick={() => window.location.assign(loginUrl(provider.id))}>{provider.label}</Button>
}

function AutoKind({ provider, onSignedIn, onError }: KindProps) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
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

function CredentialsKind({ provider, onSignedIn, onError }: KindProps) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    const result = await loginInPlace(provider.id, { username, password }).catch((err: Error) => ({
      ok: false as const,
      message: err.message,
    }))
    setBusy(false)
    if (result.ok) onSignedIn()
    else {
      setPassword('')
      onError(result.message)
    }
  }

  return (
    <form className="pro-login-form" onSubmit={submit} aria-label={provider.label}>
      <label>
        <span>Name</span>
        <TextControl value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} />
      </label>
      <label>
        <span>Password</span>
        <TextControl
          type="password"
          value={password}
          autoComplete="current-password"
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <Button type="submit" isDefault disabled={busy || !username}>
        {provider.label}
      </Button>
    </form>
  )
}

export const KINDS: Record<ProviderKind, ComponentType<KindProps>> = {
  redirect: RedirectKind,
  credentials: CredentialsKind,
  auto: AutoKind,
}
