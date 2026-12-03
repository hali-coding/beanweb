/**
 * A throwaway OpenID Connect issuer, for developing and testing sign-in
 * without an Okta tenant. Built on `oidc-provider` -- a real, certified OIDC
 * implementation -- so the server's `oidc` module is exercised against the
 * same protocol Okta speaks, discovery, PKCE, nonce and all.
 *
 * It asks for a name and a list of groups and believes both, and it keeps
 * everything in memory. **Never** point a deployed server at it.
 *
 *   npm run dev:idp            # http://localhost:8091, client "beanweb-dev"
 *
 * The tests import `startDevIdp` and pass `autoLogin`, which skips the form.
 */

import { createServer } from 'node:http'
import Provider from 'oidc-provider'

export const DEV_CLIENT_ID = 'beanweb-dev'
export const DEV_CLIENT_SECRET = 'beanweb-dev-secret-not-for-production'

const page = (body) => `<!doctype html><meta charset="utf-8"><title>Dev IdP</title>
<style>body{font:14px system-ui;margin:3em auto;max-width:22em}label{display:block;margin:.6em 0}input{width:100%}</style>
${body}`

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * @param {object} o
 * @param {number} [o.port]       0 for any free port
 * @param {string[]} o.redirectUris
 * @param {() => {username: string, groups: string[]}} [o.autoLogin]
 */
export async function startDevIdp({ port = 8091, redirectUris, autoLogin } = {}) {
  const accounts = new Map()
  let issuer = `http://localhost:${port}`

  const server = createServer()
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  port = server.address().port
  issuer = `http://127.0.0.1:${port}`

  const oidc = new Provider(issuer, {
    clients: [
      {
        client_id: DEV_CLIENT_ID,
        client_secret: DEV_CLIENT_SECRET,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
      },
    ],
    claims: {
      openid: ['sub'],
      profile: ['name', 'preferred_username'],
      email: ['email'],
      groups: ['groups'],
    },
    // Put the profile and groups in the ID token, as Okta does once a groups
    // claim is configured, rather than only behind userinfo.
    conformIdTokenClaims: false,
    findAccount: async (ctx, id) => {
      const a = accounts.get(id) ?? { username: id, groups: [] }
      return {
        accountId: id,
        claims: async () => ({
          sub: id,
          preferred_username: a.username,
          name: a.username[0].toUpperCase() + a.username.slice(1),
          email: `${a.username}@example.test`,
          groups: a.groups,
        }),
      }
    },
    interactions: { url: (ctx, interaction) => `/interaction/${interaction.uid}` },
    features: { devInteractions: { enabled: false } },
    cookies: { keys: ['dev-idp-cookie-key-not-secret'] },
  })
  oidc.on('server_error', (ctx, err) => console.error('[dev-idp]', err))

  /** Log in and grant every scope asked for, then hand back to the provider. */
  async function finish(req, res, account) {
    const id = `dev-${account.username}`
    accounts.set(id, account)
    const details = await oidc.interactionDetails(req, res)
    const grant = new oidc.Grant({ accountId: id, clientId: details.params.client_id })
    grant.addOIDCScope(String(details.params.scope))
    const grantId = await grant.save()
    await oidc.interactionFinished(req, res, { login: { accountId: id }, consent: { grantId } }, { mergeWithLastSubmission: false })
  }

  const handler = oidc.callback()
  server.on('request', async (req, res) => {
    const m = /^\/interaction\/([^/?]+)/.exec(req.url)
    if (!m) return handler(req, res)
    try {
      if (autoLogin) return await finish(req, res, autoLogin())
      if (req.method === 'POST') {
        const body = new URLSearchParams(await new Promise((r) => {
          let s = ''
          req.on('data', (c) => (s += c))
          req.on('end', () => r(s))
        }))
        const username = (body.get('username') || 'dev').trim().toLowerCase()
        const groups = (body.get('groups') || '').split(',').map((g) => g.trim()).filter(Boolean)
        return await finish(req, res, { username, groups })
      }
      await oidc.interactionDetails(req, res) // 4xx if the interaction is unknown
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        page(`<h1>Dev IdP</h1><p>Sign in as anyone. Nothing is checked.</p>
<form method="post" action="/interaction/${escape(m[1])}">
<label>User name <input name="username" value="ada" autofocus></label>
<label>Groups, comma-separated <input name="groups" value="staff"></label>
<button>Sign in</button></form>`),
      )
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end(String(err.message))
    }
  })

  return { issuer, port, close: () => new Promise((r) => server.close(r)) }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const origin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:5173'
  const { issuer } = await startDevIdp({
    port: Number(process.env.PORT) || 8091,
    redirectUris: [`${origin}/api/pro/auth/dev/callback`],
  })
  console.log(`[dev-idp] ${issuer}  client ${DEV_CLIENT_ID} / ${DEV_CLIENT_SECRET}`)
  console.log(`[dev-idp] redirect URI ${origin}/api/pro/auth/dev/callback`)
}
