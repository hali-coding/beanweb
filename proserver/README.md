# BeanWeb Pro server

The server behind BeanWeb's multi-user **Pro** edition. It handles sign-in,
stores users and groups, and keeps each user's desktop (their files,
settings and installed packages) so it follows them from one browser to
the next.

It is plain `node:http` with two dependencies: `pg` and `openid-client`. It
imports nothing from `src/`, so it could move to its own repository unchanged,
the same as `coffeeshop/`. It is mounted at `/api/pro`. In production nginx
proxies that path to it (`deploy/nginx/`); in development Vite's proxy does
(`vite.config.ts`).

## What it stores

| Table | What |
|---|---|
| `users` | One row per person per sign-in provider, keyed by the provider's stable `subject`. |
| `groups`, `user_groups` | Group memberships. Each membership comes either from the identity provider's groups claim, which is replaced on every sign-in, or from an admin. |
| `group_policy` | What a group's members may do. |
| `sessions` | The SHA-256 of each session token. The token itself only ever lives in the user's cookie. |
| `user_state` | The client's records (`beanweb.fs.v1`, `beanweb.settings.v1` and so on), one versioned row each. |
| `user_payloads` | Installed packages' files, as one opaque zip per package. |
| `container_removals` | Deleted users whose container is still to be removed. The containers themselves are in `shellsd`, not here. |
| `shared_drive`, `shared_nodes` | The shared drive: its revision counter, and a row per file and folder. Deleted rows stay without their content for a week or more, so open desktops hear about them. |
| `local_accounts` | Names, scrypt password hashes and groups for the `local` sign-in module. |

Migrations are numbered `.sql` files in `migrations/`. They are applied in
order at startup, under an advisory lock. To change the schema, add the next
number; never edit a migration that has shipped.

## Configuration

Everything is set through environment variables; `.env.example` is a template.
The server checks every variable at startup and refuses to start if any is
wrong, naming each one.

| Variable | Default | |
|---|---|---|
| `PUBLIC_ORIGIN` | required | The address users open, e.g. `https://beanweb-pro.halicode.com`. Any write from another `Origin` is refused, and cookies are `Secure` when this is https. |
| `SESSION_SECRET` | required | At least 32 characters. Signs the short-lived sign-in flow cookie. |
| `DATABASE_URL` | required | `docker-compose.yml` builds it from `DB_PASSWORD`. |
| `PORT`, `HOST` | `8090`, `0.0.0.0` | |
| `AUTH_PROVIDERS` | required | Provider ids, in the order the login screen lists them. |
| `AUTH_DEFAULT` | the `local` provider, else the first oidc one | Where the login screen sends a name nothing else claims; see *Name first*, below. |
| `AUTH_AUTO_LOGIN` | the only provider, if it is anonymous | An anonymous provider that signs visitors in on their first request, so they never see the login screen. |
| `SESSION_HOURS` / `SESSION_IDLE_MINUTES` | `12` / `120` | Absolute and idle lifetime of a session. |
| `ADMIN_GROUPS` | | Members of these groups are admins. |
| `ADMIN_SUBJECTS` | | `provider:subject` pairs who are admins. Use this to bootstrap the first admin before any group exists. |
| `DEFAULT_APPS` | `*` | The apps everyone may use: `*` or a comma-separated list of app ids. |
| `DEFAULT_ALLOW_INSTALL` / `_FACTORY_RESET` / `_SHUTDOWN` | `true` | What everyone may do before a group widens it. |
| `DEFAULT_SHARED_DRIVE` | `write` | What everyone signed in may do with the shared drive: `none`, `read` or `write`. Never applies to an anonymous guest, who gets none. |
| `DEFAULT_ALLOW_CONTAINER` | `false` | Whether everyone signed in gets a Linux shell. Never applies to an anonymous guest. |
| `DEFAULT_STARTUP` | unset | App ids opened at boot for everyone, replacing each user's own list. |
| `STATE_QUOTA_BYTES` / `PAYLOAD_QUOTA_BYTES` | 16 MiB / 64 MiB | Storage limits per user. |
| `SHARED_QUOTA_BYTES` | 16 MiB | Storage limit for the whole shared drive. Every open desktop downloads all of it. |
| `BEANCONTAINER` | `false` | Turns BeanContainer on. An image built with the build argument `WITH_BEANCONTAINER=false` has none, and refuses to start with this on. Needs the next one, and the `shells` compose profile. |
| `CONTAINER_SECRET` / `CONTAINER_URL` | / `http://proshell:8096` | Signs requests to the broker (at least 32 characters), and where that is. Its own settings are in [proshell/README.md](../proshell/README.md). |
| `APP_DEPLOY` | `false` | Lets admins deploy Pro app services from Coffee Shop ([docs/pro-apps.md](../docs/pro-apps.md)). Needs the next two, and the `apps` compose profile running the deployer. |
| `CATALOGUE_DIR` | | The Coffee Shop catalogue folder, mounted read-only (`/catalogue` in compose). A deploy reads the service description from the `.pkg` here, never from the browser. |
| `APP_IMAGE_PREFIXES` | | The only registries/repositories a service image may come from, e.g. `ghcr.io/acme/beanweb-app-`. |
| `APPS_HOST` / `APP_PORT_RANGE` | `appsd` / `18000-18999` | Where deployed services are published, and the ports handed out on it. |
| `APP_UPSTREAMS` / `APP_UPSTREAM_SECRET` | | Development: `id=http://host:port` pairs forwarded to services you run yourself, signed with this secret (at least 32 characters). |

Each provider is configured with variables named `AUTH_<ID>_…`, where `<ID>`
is the provider's id in upper case:

| Variable | Kind | |
|---|---|---|
| `KIND` | all | `oidc`, `local` or `anonymous`. Defaults to `local` for an id of `local`, and to `anonymous` for `kiosk` or `guest`. |
| `LABEL` | all | The text on the login screen's button. |
| `REQUIRE_GROUPS` | all | Refuse sign-in unless the user is in one of these groups. |
| `DOMAINS` | oidc, local | Email domains whose people sign in here, e.g. `example.com`. |
| `ISSUER`, `CLIENT_ID`, `CLIENT_SECRET` | oidc | From the identity provider. |
| `SCOPES` | oidc | Default `openid profile email`. Add `groups` if your provider ties the claim to a scope. |
| `GROUPS_CLAIM` | oidc | Default `groups`. |
| `ALLOW_INSECURE` | oidc | Allows a plain-http issuer. **Only** for `dev/idp.mjs`. |
| `MAX_ATTEMPTS`, `LOCK_MINUTES` | local | Default `5` and `15`: after that many failed passwords in a row, the account refuses every attempt until that many minutes after the last one. |
| `MIN_PASSWORD` | local | Default `10`. The shortest password `accounts.mjs` will set. |
| `USERNAME`, `DISPLAY_NAME`, `GROUPS` | anonymous | Who a guest is. |
| `PERSIST` | anonymous | Default `false`. When false, a guest's desktop is never stored, on the server or in the browser. Set it to `true` only if every visitor should share one saved desktop. |

## Name first

The login screen asks for a name and nothing else, then shows the way in
that fits it: a password box for a local account, or straight to the
identity provider with the name passed along as OIDC's `login_hint`, so it
is not typed twice. A guest provider is not a name and stays a button
beside the first step. `POST /auth/discover` decides, in this order:

1. An email address whose domain a provider lists in `AUTH_<ID>_DOMAINS`.
2. A local account with that name.
3. `AUTH_DEFAULT`.

With only one provider that asks for a name, it is always that one and
nothing is looked up. With more, step 2 tells whoever asks whether a local
account exists. Every name-first login page pays that price. Where it
matters, keep to one provider, or route by domain and leave local accounts
out.

## Local accounts

With a provider of kind `local` (`AUTH_PROVIDERS=local`), people sign in
with a name and password kept in this database. There is no sign-up page
and no admin window for these accounts yet. They are managed with
`accounts.mjs` on the server:

```bash
cd /var/www/beanweb-proserver-test        # where docker-compose.yml is
docker compose exec proserver node accounts.mjs add ada --name "Ada Lovelace" --groups beanweb-admins
docker compose exec proserver node accounts.mjs list
```

| Command | |
|---|---|
| `add <name> [--name "Display"] [--groups a,b]` | A new account. Asks for the password. |
| `passwd <name>` | A new password. Ends every session the account has. |
| `groups <name> <a,b>` | Replaces the account's groups (`-` for none). Takes effect from the next sign-in. |
| `rename <name> "Display"` | Changes the name shown on the desktop. |
| `unlock <name>` | Clears a lockout. |
| `remove <name> [--with-desktop]` | Deletes the account and ends its sessions. The desktop is kept unless asked. |
| `list` | Every account, its groups, last login and current failures. |

- **Passwords are never arguments.** On a terminal the tool asks twice,
  without echo. With `exec -T` it reads the first line of stdin instead.
- **Names are case-insensitive** and stored in lower case.
- **Hashing.** Passwords are hashed with scrypt from `node:crypto`
  (N=2^15, r=8, about 100 ms each). Each hash stores its own parameters.
- **Unknown names.** A sign-in with a name that does not exist still costs a
  hash, so its timing and answer match a wrong password.
- **Groups.** An account's groups are sent at sign-in the way an identity
  provider's claim is. `ADMIN_GROUPS` and group policies therefore work
  unchanged, and memberships an admin adds through the API are kept as well.

## Policy

A user's policy starts from the `DEFAULT_*` values, and each of their groups'
policies can only add to it:
- an app is allowed if the defaults or any of the user's groups allow it;
- a switch is on if the defaults or any of the user's groups turn it on;
- `allowContainer` is on if any of them turns it on, and off by default. It is
  not part of `apps`: every app does not include a shell, and the switch adds
  `beancontainer` to a list that lacks it;
- `sharedDrive` is the most that any of them gives: `none`, `read` or `write`;
- `startup` is the exception, because two different first screens cannot be
  combined: the group policy with the lowest `priority` that sets one wins.

So the defaults are the floor. For a three-app kiosk, set `DEFAULT_APPS` to
those three apps and give staff more through a group. Admins get everything.

An app list covers packages too: a package a user installs from Coffee Shop
registers under its own id, so under a list that does not name it, it
installs but never appears. Give a group that may install `apps: null`
(every app), or list the package ids it should see.

The client hides whatever the policy leaves out, but that is presentation, not
security: every app is code already in the browser. The server enforces the
rest:
- it serves only the session's own records, and the shared drive only to those
  whose `sharedDrive` allows it;
- it refuses package uploads when `allowInstall` is off;
- it refuses every write to the records of a session that does not persist;
- it checks admin on every `/admin` route.

## API

Every route is under `/api/pro`. Any request that is not a GET must carry an
`Origin` equal to `PUBLIC_ORIGIN`.

| Route | |
|---|---|
| `GET /health` | Also checks the database. |
| `GET /auth/providers` | `{ providers: [{ id, kind, label }] }` |
| `POST /auth/discover` `{username}` | `{ provider: { id, kind, label } }`: which provider that name signs in with. |
| `GET /auth/:id/login[?login_hint=…]` → `GET /auth/:id/callback` | Sign-in for redirect providers. Failures are sent back to `/?login_error=…`. |
| `POST /auth/:id/login` | Sign-in for `auto` and `credentials` providers. |
| `GET /session` | `{ user, policy }`, or `{ user: null }` when nobody is signed in. |
| `POST /logout` | Ends the session on the server. |
| `GET /state` | Every record the user has: `{ state: { key: { value, version } } }`. |
| `PUT /state/:key`, `DELETE /state/:key` | Require `If-Match: <version last seen>` (0 for a new record). Returns 409 if another session wrote first and 413 if over quota. |
| `GET` / `PUT` / `DELETE /payloads/:id` | A package's files. |
| `GET /shared[?since=<revision>]` | The shared drive: `{ revision, complete, nodes, removed, access }`, or only what changed after a revision. `complete: true` means `nodes` is everything, which is also the answer to a revision too old to say what changed since. With `since` it does not count as the session being used, because desktops ask on a timer. |
| `PUT /shared/file?path=`, `DELETE /shared/node?path=` | Require `If-Match`: for a file, the version it was based on (0 for a new one); for a deletion, the newest version seen in there. 409 with `{ conflict: { version, by, kind } }` if someone else got there first. |
| `GET /container/attach?id&cols&rows` | The shell, as a WebSocket. Checks `Origin` itself, being a GET, and closes with 4001 once the session or the permission is gone. |
| `GET /container`, `POST /container/{resize,stop,reset,erase}` | The user's own container. A reset loses everything but `~/storage`, and an erase, which a factory reset does, that too. |
| `POST /shared/folder` `{path}`, `POST /shared/rename` `{path, name}` | 409 if the name is taken. |
| `GET /apps` | `{ apps: [{ id, status, version, desiredVersion, previousVersion, detail? }] }`: every app service; `detail` (the last failure) for admins only. |
| `GET` … `DELETE /apps/:id/<path>` | The gateway to an app's service: session, policy and Origin checked, cookies stripped, `X-BeanWeb-Identity` signed in. 403 if the policy leaves the app out, 503 if it is not running. |
| `PUT /admin/apps/:id`, `POST /admin/apps/:id/rollback`, `DELETE /admin/apps/:id` | Deploy or update from the catalogue, go back to the previous image, stop (data kept). 202; 501 while `APP_DEPLOY` is off. |
| `GET /admin/users`, `PATCH /admin/users/:id` `{admin}`, `DELETE /admin/users/:id` | |
| `GET /admin/groups`, `POST /admin/groups` `{name}`, `DELETE /admin/groups/:id` | |
| `PUT` / `DELETE /admin/groups/:id/members/:userId` | An admin's membership. Memberships from the identity provider return at the user's next sign-in. |
| `PUT /admin/groups/:id/policy` `{apps, allowInstall, allowFactoryReset, allowShutdown, allowContainer, sharedDrive, startup, priority}`, `DELETE …/policy` | |

## Writing a sign-in module

`auth/index.mjs` describes the interface. A module is a factory, registered
in `FACTORIES`, that returns:
- an `id` and a `label`;
- a `kind`, which tells the login screen how to offer it;
- the methods that kind needs:
  - **redirect**: `begin()` and `callback()`;
  - **credentials**: `verify(fields)`, which returns null for a mismatch;
  - **auto**: `authenticate()`.

Each method returns an Identity:
`{ provider, subject, username, displayName, email?, groups }`.

A factory is called as `factory(providerConfig, config, { pool })`.

Okta, Entra ID, Google and Keycloak are all the one `oidc` kind with
different configuration. `local` (`auth/local.mjs`) is the `credentials` kind;
LDAP would be another module of that kind, and the login screen's form already
serves it, so it would need no client change.

## Running it locally

`npm run pro up` in the repository's root starts all of it in Docker, with
BeanContainer, the Coffee Shop, the client and three accounts, and prints how to
use it. `npm run pro down` deletes everything in it. To run this server by
itself, or against an OIDC provider:

```bash
# a database (no published port in compose; this one is for your machine only)
docker run -d --rm --name beanweb-pro-devdb -e POSTGRES_USER=beanweb \
  -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=beanweb -p 127.0.0.1:5433:5432 postgres:17

npm install
PUBLIC_ORIGIN=http://localhost:5173 npm run dev:idp      # a throwaway OIDC issuer on :8091
cp .env.dev.example .env.dev && npm run dev               # this server on :8090
cd .. && npm run dev:pro                                  # the Pro client on :5173
```

`dev/idp.mjs` is an `oidc-provider` issuer that asks for a name and a list of
groups and believes both. It exists for development and the tests only.

## Tests

```bash
docker run -d --rm --name beanweb-proserver-testdb -e POSTGRES_USER=beanweb \
  -e POSTGRES_PASSWORD=test -e POSTGRES_DB=beanweb_test -p 127.0.0.1:55432:5432 postgres:17
TEST_DATABASE_URL=postgres://beanweb:test@127.0.0.1:55432/beanweb_test npm test
```

Each test file works in a schema of its own. Without `TEST_DATABASE_URL`,
only the database-free tests run and the rest are reported as skipped. CI
runs the full suite against a Postgres service container. `test/oidc.test.mjs`
runs the whole OpenID Connect round trip against `dev/idp.mjs`, including
discovery, PKCE, state and nonce.
