import * as client from 'openid-client'

/**
 * OpenID Connect, authorization code flow with PKCE -- Okta, Entra ID, Google,
 * Keycloak, anything that publishes `/.well-known/openid-configuration`.
 *
 * Built on `openid-client` rather than by hand: state, nonce, PKCE, ID token
 * signature and claim validation are exactly the parts that are easy to get
 * subtly wrong, and that library is certified for them.
 *
 * Discovery is lazy and retried: an identity provider that is down when the
 * server starts makes signing in fail until it is back, not the whole server.
 *
 * Groups come from the claim named by `AUTH_<ID>_GROUPS_CLAIM` (default
 * `groups`), read from the ID token and, failing that, from userinfo. Okta
 * sends none until a groups claim is added to the authorization server --
 * see deploy/README.md.
 */
export function createOidcProvider(p, config) {
  let discovered = null

  const configuration = () => {
    if (!discovered) {
      discovered = client
        .discovery(
          new URL(p.issuer),
          p.clientId,
          undefined,
          client.ClientSecretPost(p.clientSecret),
          p.allowInsecure ? { execute: [client.allowInsecureRequests] } : undefined,
        )
        .catch((err) => {
          discovered = null // try again on the next sign-in
          throw new Error(`the identity provider could not be reached (${err.message})`)
        })
    }
    return discovered
  }

  const redirectUri = `${config.publicOrigin}/api/pro/auth/${p.id}/callback`

  return {
    id: p.id,
    kind: 'redirect',
    label: p.label,

    /** `loginHint` is the name typed on the login screen, passed on as OIDC's
     *  `login_hint` so the identity provider does not ask for it twice. */
    async begin({ loginHint } = {}) {
      const oidc = await configuration()
      const verifier = client.randomPKCECodeVerifier()
      const flow = { state: client.randomState(), nonce: client.randomNonce(), verifier }
      const url = client.buildAuthorizationUrl(oidc, {
        redirect_uri: redirectUri,
        scope: p.scopes,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state: flow.state,
        nonce: flow.nonce,
        ...(loginHint ? { login_hint: loginHint } : {}),
      })
      return { url: url.href, flow }
    },

    /** `currentUrl` is the callback as the browser requested it. */
    async callback({ currentUrl }, flow) {
      const oidc = await configuration()
      const tokens = await client.authorizationCodeGrant(oidc, currentUrl, {
        pkceCodeVerifier: flow.verifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        idTokenExpected: true,
      })
      let claims = tokens.claims() ?? {}
      if (!Array.isArray(claims[p.groupsClaim]) && tokens.access_token) {
        try {
          claims = { ...(await client.fetchUserInfo(oidc, tokens.access_token, claims.sub)), ...claims }
        } catch {
          /* no userinfo endpoint, or it refused: carry on without groups */
        }
      }
      const raw = claims[p.groupsClaim]
      const groups = Array.isArray(raw) ? raw.filter((g) => typeof g === 'string') : typeof raw === 'string' ? [raw] : []
      const username = str(claims.preferred_username) ?? str(claims.email) ?? claims.sub
      return {
        provider: p.id,
        subject: claims.sub,
        username,
        displayName: str(claims.name) ?? username,
        email: str(claims.email),
        groups,
      }
    },
  }
}

const str = (v) => (typeof v === 'string' && v ? v : undefined)
