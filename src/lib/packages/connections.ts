/**
 * The `Connection-Allowlist` header BeanWeb's page is served with.
 *
 * The policies on a package's frame leave one thing out: a hostname. A browser
 * looks one up, or opens a connection to it, before it finds out the request
 * is not allowed, and data can be written into the name. This header is checked
 * before the lookup, and a package's frame inherits it, as does any frame
 * inside that. Chrome and Edge have it from 152; elsewhere it does nothing.
 *
 * It holds for the whole page, not only for packages, so it has to name every
 * other host the page itself goes to:
 *
 * - `api.anthropic.com`, which the Claude app calls from the browser
 * - `github.com`, which About and the package help link to
 *
 * `redirects=allow` is for Pro: signing in goes to BeanWeb's own server, which
 * sends the browser on to an identity provider this file cannot know. WebRTC is
 * blocked by the header's own default.
 *
 * nginx sends it, so the text is repeated in `docker/nginx.conf` and in each
 * site in `deploy/nginx/`; `tests/connections.test.ts` keeps them the same.
 */
export const CONNECTION_ALLOWLIST =
  '(response-origin "https://api.anthropic.com" "https://github.com"); redirects=allow'
