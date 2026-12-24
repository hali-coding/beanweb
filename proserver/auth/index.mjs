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
 * (`local` adds `memberOf`, its groups being in the database already.)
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

/**
 * The login screen asks for a name first and then shows the way in that fits
 * it -- a password box, or a trip to the identity provider. This decides
 * which, in order:
 *
 *  1. An email address whose domain a provider lists in `AUTH_<ID>_DOMAINS`.
 *  2. A local account with that name.
 *  3. `AUTH_DEFAULT` (by default the local provider, else the first that asks
 *     who you are).
 *
 * With only one provider that asks, it is always that one and nothing is
 * looked up. With more, step 2 does tell a caller whether a local account
 * exists -- the price of asking for the name before the password, paid by
 * every identifier-first login page. Leave local accounts out, or keep one
 * provider, where that matters.
 */
export async function chooseProvider(providers, config, name) {
  const askers = [...providers.values()].filter((p) => p.kind !== 'auto')
  if (askers.length <= 1) return askers[0] ?? null
  const at = name.lastIndexOf('@')
  if (at > 0) {
    const domain = name.slice(at + 1).toLowerCase()
    const byDomain = config.providers.find((p) => p.domains?.includes(domain))
    if (byDomain && providers.has(byDomain.id)) return providers.get(byDomain.id)
  }
  for (const p of askers) {
    if (p.hasAccount && (await p.hasAccount(name))) return p
  }
  return providers.get(config.defaultProvider) ?? askers[0]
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
