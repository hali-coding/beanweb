import { createOidcProvider } from './oidc.mjs'
import { createAnonymousProvider } from './anonymous.mjs'
import { createLocalProvider } from './local.mjs'

/**
 * Sign-in providers, one module per *kind* of provider.
 *
 * Every provider is an object with an `id`, a `label`, a `kind` that tells the
 * login screen how to offer it, and the methods that kind needs:
 *
 *   kind 'redirect'     begin(ctx) -> { url, flow }
 *                       callback(ctx, flow) -> Identity
 *     Leaves the page for an identity provider and comes back. `flow` is
 *     whatever the provider must remember across the round trip (state,
 *     nonce, PKCE verifier); app.mjs keeps it in a signed, short-lived
 *     cookie, so a provider never needs storage of its own.
 *
 *   kind 'credentials'  verify(fields) -> Identity | null
 *     A form posted to the server: `local` (accounts in this database), and
 *     later perhaps LDAP. Null means the name and password did not match;
 *     throwing an HttpError (429, say) shows its message instead.
 *
 *   kind 'auto'         authenticate() -> Identity
 *     Needs nothing from the person: a kiosk's guest.
 *
 * and an Identity is
 *
 *   { provider, subject, username, displayName, email?, groups: string[] }
 *
 * `subject` is the provider's stable id for the person -- never the username,
 * which people change. `persist` on the provider says whether its sessions
 * keep a desktop on the server.
 *
 * Adding a provider type is a module exporting a factory, and a line below.
 * A factory is called as `factory(providerConfig, config, { pool })`.
 * Okta, Entra ID, Google and Keycloak are all the one `oidc` type with
 * different configuration.
 */
const FACTORIES = {
  oidc: createOidcProvider,
  anonymous: createAnonymousProvider,
  local: createLocalProvider,
}

export function createProviders(config, deps = {}) {
  const providers = new Map()
  for (const p of config.providers) {
    const factory = FACTORIES[p.kind]
    if (!factory) throw new Error(`no sign-in module for kind "${p.kind}"`)
    providers.set(p.id, { requireGroups: p.requireGroups, persist: true, ...factory(p, config, deps) })
  }
  return providers
}
