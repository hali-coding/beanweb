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
| `users` | One row per person per sign-in provider, keyed by the provider's stable `subject`, and whether they have been disabled. A local account has its row from the day it is made. |
| `groups`, `user_groups` | Group memberships. Each membership comes either from the identity provider's groups claim, which is replaced on every sign-in, or from here. |
| `roles`, `user_roles`, `group_roles` | What each role may do, and who holds one. |
| `policies`, `group_policies` | What each policy decides, as JSON, and which groups have it. |
| `audit_log` | Every change to any of these: when, who, what. |
| `sessions` | The SHA-256 of each session token. The token itself only ever lives in the user's cookie. |
| `user_state` | The client's records (`beanweb.fs.v1`, `beanweb.settings.v1` and so on), one versioned row each. |
| `user_payloads` | Installed packages' files, as one opaque zip per package. |
| `container_removals` | Deleted users whose container is still to be removed. The containers themselves are in `shellsd`, not here. |
| `shared_drive`, `shared_nodes` | The shared drive: its revision counter, and a row per file and folder. Deleted rows stay without their content for a week or more, so open desktops hear about them. |
| `drives`, `drive_groups` | S3 drives: where each is, its keys encrypted with `DRIVES_KEY`, and the groups that have it. One with no `owner_id` is the organisation's. |
| `local_accounts` | Names and scrypt password hashes for the `local` sign-in module. |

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
| `BOOTSTRAP_ADMIN` | | The first Administrator: `group:<name>`, or `<provider>:<subject>`, the provider's id for one person. Only looked at when someone signs in while there is no Administrator; see *Roles*, below. |
| `STATE_QUOTA_BYTES` / `PAYLOAD_QUOTA_BYTES` | 16 MiB / 64 MiB | Storage limits per user. |
| `SHARED_QUOTA_BYTES` | 16 MiB | Storage limit for the whole shared drive. Every open desktop downloads all of it. |
| `DRIVES_KEY` | | 32 bytes in base64. Encrypts the keys of S3 drives; without it there are no drives. Or `DRIVES_KEY_FILE`, for a mounted secret. See *S3 drives*, below. |
| `DRIVES_KEY_PREVIOUS` | | The key before, while changing it. Also as `_FILE`. |
| `DRIVES_ALLOWED_ENDPOINTS` | | Storage servers that are not on a public https address, as exact origins (`http://10.0.0.5:9000`), comma-separated. |
| `BEANCONTAINER` | `false` | Turns BeanContainer on. An image built with the build argument `WITH_BEANCONTAINER=false` has none, and refuses to start with this on. Needs the next one, and the `shells` compose profile. |
| `CONTAINER_SECRET` / `CONTAINER_URL` | / `http://proshell:8096` | Signs requests to the broker (at least 32 characters), and where that is. Its own settings are in [proshell/README.md](../proshell/README.md). |
| `APP_DEPLOY` | `false` | Lets Administrators deploy Pro app services from Coffee Shop ([docs/pro-apps.md](../docs/pro-apps.md)). Needs the next two, and the `apps` compose profile running the deployer. |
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
| `MIN_PASSWORD` | local | Default `10`. The shortest password that can be set. |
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
with a name and password kept in this database. There is no sign-up page. The
accounts are managed through the API, or with `accounts.mjs` on the server:

```bash
cd /var/www/beanweb-proserver-test        # where docker-compose.yml is
docker compose exec proserver node accounts.mjs add ada --name "Ada Lovelace" --role administrator
docker compose exec proserver node accounts.mjs list
```

| Command | |
|---|---|
| `add <name> [--name "Display"] [--groups a,b] [--role r] [--restore]` | A new account. Asks for the password. `--restore` gives it the desktop a removed account of that name left. |
| `passwd <name>` | A new password. Ends every session the account has, and a lockout. |
| `groups <name> <a,b>` | Replaces the groups it was given here (`-` for none). |
| `rename <name> "Display"` | Changes the name shown on the desktop. |
| `unlock <name>` | Clears a lockout. |
| `remove <name> [--with-desktop]` | Deletes the account and ends its sessions. The desktop is kept unless asked, also for an account already removed. |
| `list` | Every account, its groups, last login and current failures. |

- **Passwords are never arguments.** On a terminal the tool asks twice,
  without echo. With `exec -T` it reads the first line of stdin instead.
- **Names are case-insensitive** and stored in lower case.
- **A name is one user's.** A removed account whose desktop was kept still has
  its name, so it cannot be given to somebody else by accident: restore it, or
  delete it with `remove <name> --with-desktop` or in the Organization window.
  `rescue` restores it. The same name at another provider is another user.
- **Hashing.** Passwords are hashed with scrypt from `node:crypto`
  (N=2^15, r=8, about 100 ms each). Each hash stores its own parameters.
- **Unknown names.** A sign-in with a name that does not exist still costs a
  hash, so its timing and answer match a wrong password.
- **Groups.** An account's groups are ordinary memberships, there from the day
  it is made.

## Command line, and the way back in

The rest of `accounts.mjs` is for anyone, however they sign in. `<who>` is a
name, an email address or the provider's id, with the provider in front when two
people share it (`okta:ada`).

| Command | |
|---|---|
| `users` | Everyone who has signed in or has an account, with their roles and groups. |
| `disable <who>`, `enable <who>` | Ends their sessions and refuses to sign them in, or undoes that. |
| `signout <who>` | Ends their sessions. |
| `roles`, `grant <who> <role>`, `revoke <who> <role>` | The roles there are, and who holds one. `group:<name>` in place of `<who>` gives one to a group. |
| `rescue <who>` | Makes them a working Administrator, whatever has been done to them. |
| `policies`, `assign <group> <policy>`, `unassign <group> <policy>` | Lists the policies and who has each, gives a group one, takes it away. |
| `reset-policy everyone`, `reset-policy <policy>` | Everyone's is wide open again, as at first. Any other then decides nothing. |

**If nobody can get in or nobody is an Administrator any more**, run `rescue`.
It enables and unlocks the person and gives them the role. For a local account
it also asks for a new password, and makes the account if there is none:

```bash
docker compose exec proserver node accounts.mjs rescue ada
docker compose run --rm proserver node accounts.mjs rescue ada    # when the server will not start
```

It needs only `DATABASE_URL` and the `AUTH_*` settings to be right. For someone
who signs in with an identity provider it cannot help while that is down, so keep
one local account for the day it is: add `local` to `AUTH_PROVIDERS`.

These commands do not ask for a role, as whoever can run them can already reach
the database. What they change is in the log as `cli`. Leaving nobody who can
manage roles takes `--force`.

## Roles

A role is a set of capabilities, held by a user or by a group. Giving one to a
group is how an identity provider's group comes to carry it. The server only
ever asks for a capability, never for a role by name.

| Role | |
|---|---|
| `administrator` | Everything, including who holds a role. Gets every app and switch whatever the policies say, is `admin` to Pro apps, and deploys them. Stops anyone’s BeanContainer and sets what they may all use. |
| `user-manager` | Accounts, groups and memberships. |
| `policy-manager` | Policies, and which groups have them. |
| `auditor` | Sees all of it and the log, and changes nothing. |
| `beancontainer` | A Linux shell, [BeanContainer](../proshell/README.md). Manages nothing. |

- **Someone who manages something here can only be changed by an Administrator**,
  and so can a group that makes people so. Otherwise resetting the right password
  would be a promotion. `beancontainer` alone does not count, so a user manager
  can still set a developer's password.
- **Only an Administrator hands out a role**, `beancontainer` included. Putting
  someone in a group that has one is handing it out, and so is making an account
  in it.
- **A policy manager cannot give what they do not have themselves**, by a policy's
  settings, by giving it to a group, or by lifting one that holds people back
  (their own included). What a policy gave already may stay. A policy that a group
  with such a role has is out of their reach.
- Nobody can disable, delete or demote themselves, and the last Administrator
  cannot be removed.
- **A guest never holds a role**, not even through a group.

The first Administrator comes from `BOOTSTRAP_ADMIN`, or from
`accounts.mjs add <name> --role administrator`.

**Upgrading from a server with `ADMIN_GROUPS`.** Migration 006 is a fresh start:
groups, memberships, group policies and admin flags are dropped. People, their
desktops and passwords, the shared drive and app services stay. Set
`BOOTSTRAP_ADMIN` before the upgrade, or run `rescue` after it. `ADMIN_GROUPS`,
`ADMIN_SUBJECTS` and every `DEFAULT_*` setting are no longer read, and the server
names the ones still set when it starts.

## Policy

A policy has a name and any of these settings: `apps`, `allowInstall`,
`allowFactoryReset`, `allowShutdown`, `sharedDrive` and `startup`. **Everyone's has
all of them, and is what a person gets. A policy given to one of their groups
decides the settings it has, in place of Everyone's, and leaves the rest alone.**
So it can take away as well as give. Where several of a person's policies decide
the same setting, the most generous one holds:
- `apps`: all their lists together, or every app (`"*"`) if one says so;
- a switch is on if one of them turns it on;
- `sharedDrive` is the most that any of them gives: `none`, `read` or `write`;
- `startup`: all their lists together; a list beats `"own"`, the person's own.

A new server's Everyone is wide open: every app, every switch, the shared drive to
write. **That includes a guest**, except for the shared drive, which no guest gets,
and the data of Pro apps, which needs a policy that names the app. If the server has
a guest button on a public address, narrow Everyone's or give the guest's group a
policy first.

BeanContainer is in no policy: it takes the `beancontainer` role. Every app does
not include it, and the role adds it to a list that lacks it. The session still
says `allowContainer`, and a policy sent with that on is refused.

Everyone's policy cannot be renamed, deleted or given to a group. Policies belong to
groups, never to one person.

**Upgrading.** Migration 009 opens Everyone's policy if it is still exactly what a
new server had before (four apps and nothing else), and keeps one that somebody has
changed. Each group's own policy becomes one of the same name, holding only what it
added. `priority` is gone.

An app list covers packages too: a package a user installs from Coffee Shop
registers under its own id, so under a list that does not name it, it
installs but never appears. Give a group that may install every app
(`"*"`), or list the package ids it should see.

The client hides whatever the policy leaves out, but that is presentation, not
security: every app is code already in the browser. The server enforces the
rest:
- it serves only the session's own records, and the shared drive only to those
  whose `sharedDrive` allows it;
- it refuses package uploads when `allowInstall` is off;
- it refuses every write to the records of a session that does not persist;
- it checks a capability on every `/admin` route.

## S3 drives

`drives.mjs` is who has which drive, `s3.mjs` what is done in a bucket, `vault.mjs`
the encryption and `outbound.mjs` where a request may go.

- **Keys** are sealed with AES-256-GCM. The drive, its owner, its endpoint and the
  field are authenticated with them, so a row copied onto another drive, or an
  endpoint changed in the database, does not decrypt. No route returns a key.
- **Addresses** are checked on the connection itself, after the name has been looked
  up, so a name that changes its answer gains nothing. Redirects are not followed. An
  endpoint in `DRIVES_ALLOWED_ENDPOINTS` skips the check, so the bucket always goes in
  the path there, whatever the drive says: in front of the host it would be another host.
- **Failures** of the storage server are a 424 with the reason, and not a 502 or 504:
  Cloudflare replaces the body of those with a page of its own.
- **Changes** compare the ETag first and then send `If-Match` or `If-None-Match`.
  Both are needed: MinIO ignores `If-Match` on a deletion, and `If-None-Match` on the
  copy a rename makes, without a word. There, a change made in the moment between the
  comparison and the request is lost. Adding a
  drive tries this on the server, and one that replaces a file regardless is read only.

To change `DRIVES_KEY`: put the new one in `DRIVES_KEY` and the old one in
`DRIVES_KEY_PREVIOUS`, restart, run
`docker compose exec proserver node drive-keys.mjs rotate`, and take
`DRIVES_KEY_PREVIOUS` out again.

## API

The Organization window (`src/pro/Organization.tsx`) uses the admin routes and
nothing else, so anything it does can be scripted.

Every route is under `/api/pro`. Any request that is not a GET must carry an
`Origin` equal to `PUBLIC_ORIGIN`.

| Route | |
|---|---|
| `GET /health` | Also checks the database. |
| `GET /auth/providers` | `{ providers: [{ id, kind, label }] }` |
| `POST /auth/discover` `{username}` | `{ provider: { id, kind, label } }`: which provider that name signs in with. |
| `GET /auth/:id/login[?login_hint=…]` → `GET /auth/:id/callback` | Sign-in for redirect providers. Failures are sent back to `/?login_error=…`. |
| `POST /auth/:id/login` | Sign-in for `auto` and `credentials` providers. |
| `GET /session` | `{ user, policy }`, with `user.capabilities`, or `{ user: null }` when nobody is signed in. |
| `POST /logout` | Ends the session on the server. |
| `GET /state` | Every record the user has: `{ state: { key: { value, version } } }`. |
| `PUT /state/:key`, `DELETE /state/:key` | Require `If-Match: <version last seen>` (0 for a new record). Returns 409 if another session wrote first and 413 if over quota. |
| `GET` / `PUT` / `DELETE /payloads/:id` | A package's files. |
| `GET /shared[?since=<revision>]` | The shared drive: `{ revision, complete, nodes, removed, access }`, or only what changed after a revision. `complete: true` means `nodes` is everything, which is also the answer to a revision too old to say what changed since. With `since` it does not count as the session being used, because desktops ask on a timer. |
| `PUT /shared/file?path=`, `DELETE /shared/node?path=` | Require `If-Match`: for a file, the version it was based on (0 for a new one); for a deletion, the newest version seen in there. 409 with `{ conflict: { version, by, kind } }` if someone else got there first. |
| `GET /container/attach?id&cols&rows` | The shell, as a WebSocket. Checks `Origin` itself, being a GET, and closes with 4001 once the session or the permission is gone. |
| `GET /container`, `POST /container/{resize,stop,reset,erase}` | The user's own container. A reset loses everything but `~/storage`, and an erase, which a factory reset does, that too. |
| `POST /shared/folder` `{path}`, `POST /shared/rename` `{path, name}` | 409 if the name is taken. |
| `GET /drives` | The drives this person has: `{ drives: [{ id, name, mine, writable, settings?, safeWrites? }] }`, with `settings` for their own. Never a key, only `keyHint`. |
| `POST /drives`, `PUT /drives/:id` `{name, endpoint, region, bucket, prefix, pathStyle, readOnly, accessKeyId, secretAccessKey}`, `DELETE /drives/:id`, `DELETE /drives` | Their own; the last is all of them. Saving connects first, and answers `{ id, writes }`: `safe`, `unsafe`, `denied` or `off`. Empty keys leave them as they are, unless the endpoint changes. |
| `POST /drives/test` | The same body, with `id` for one there is. Saves nothing. 20 a minute. |
| `GET /drives/:id/list?path=[&token=]` | `{ nodes, skipped, next }`, a page at a time. |
| `GET /drives/:id/file?path=`, `GET …/download?path=` | A text file as JSON (413 over 2 MiB, 415 if not text), or any file as it is. |
| `PUT /drives/:id/file?path=`, `DELETE …/node?path=` | Require `If-Match: "<etag>"`, or `If-None-Match: *` for a new file; an empty folder is deleted without either. 409 with `{ conflict }` as for the shared drive. |
| `POST /drives/:id/folder` `{path}`, `POST …/rename` `{path, name}` | Only a file can be renamed. |
| `GET /apps` | `{ apps: [{ id, status, version, desiredVersion, previousVersion, detail? }] }`: every app service; `detail` (the last failure) for those who can deploy. |
| `GET` … `DELETE /apps/:id/<path>` | The gateway to an app's service: session, policy and Origin checked, cookies stripped, `X-BeanWeb-Identity` signed in. 403 if the policy leaves the app out, 503 if it is not running. |
| `PUT /admin/apps/:id`, `POST /admin/apps/:id/rollback`, `DELETE /admin/apps/:id` | Deploy or update from the catalogue, go back to the previous image, stop (data kept). 202; 501 while `APP_DEPLOY` is off. |
| `GET /admin/users`, `GET /admin/users/:id/effective` | Everyone, with roles, memberships and who gave each (`idp`, `local`); and what one person may do and which policy decides it. |
| `POST /admin/users` `{username, displayName?, password, groups?, provider?}` | A local account. |
| `PATCH /admin/users/:id` `{disabled}` or `{displayName}`, `DELETE /admin/users/:id` | Only a local account can be renamed. A deletion takes the desktop too. Someone from an identity provider is back at their next sign-in, so disable them instead. |
| `PUT /admin/users/:id/password` `{password}`, `POST …/unlock`, `POST …/signout` | The first two for local accounts. |
| `GET /admin/groups`, `POST /admin/groups` `{name, description?}`, `PATCH /admin/groups/:id` `{description}`, `DELETE /admin/groups/:id` | |
| `PUT` / `DELETE /admin/groups/:id/members/:userId` | Memberships given here. The identity provider's cannot be removed. |
| `GET /admin/roles`, `PUT` / `DELETE /admin/users/:id/roles/:role`, `PUT` / `DELETE /admin/groups/:id/roles/:role` | |
| `GET /admin/policies`, `POST /admin/policies` `{name, description?, settings?}` | Everyone's first, each with the ids of its `groups`. |
| `PATCH /admin/policies/:id` `{name?, description?, settings?}`, `DELETE /admin/policies/:id` | `settings` replaces all of them. One that is missing or null is as in Everyone's; in Everyone's own none may be missing. |
| `PUT` / `DELETE /admin/groups/:id/policies/:policyId` | Give a group a policy, or take it away. |
| `GET /admin/drives`, `POST /admin/drives`, `PUT /admin/drives/:id`, `POST /admin/drives/test`, `DELETE /admin/drives/:id` | The organisation's drives, as `/drives` with `everyone` (`none`, `read`, `write`) and `groups: [{ id, access }]`. Of a personal one it lists only the name, owner and endpoint, and can delete it. |
| `GET /admin/providers` | How people sign in, without secrets. |
| `GET /admin/audit[?before=<id>]` | The log, newest first, 200 at a time. |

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
`{ provider, subject, username, displayName, email?, groups }`. Its `groups` are
recorded as the provider's; `local` sends none, its accounts' being here already.

A factory is called as `factory(providerConfig, config, { pool })`.

Okta, Entra ID, Google and Keycloak are all the one `oidc` kind with
different configuration. `local` (`auth/local.mjs`) is the `credentials` kind;
LDAP would be another module of that kind, and the login screen's form already
serves it, so it would need no client change.

## Running it locally

`npm run pro up` in the repository's root starts all of it in Docker, with
an S3 drive on RustFS and one on MinIO, BeanContainer, the Coffee Shop, the client and three accounts, and prints how to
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
docker run -d --rm --name beanweb-test-s3 -e RUSTFS_ACCESS_KEY=beanweb-test-key \
  -e RUSTFS_SECRET_KEY=beanweb-test-secret -p 127.0.0.1:9000:9000 rustfs/rustfs:1.1.0
TEST_DATABASE_URL=postgres://beanweb:test@127.0.0.1:55432/beanweb_test \
  TEST_S3_ENDPOINT=http://127.0.0.1:9000 npm test
```

Each test file works in a schema of its own. Without `TEST_DATABASE_URL`,
only the database-free tests run and the rest are reported as skipped, and the
drives' need `TEST_S3_ENDPOINT` as well. CI runs the full suite against Postgres
and RustFS. Run the drives' against MinIO too when `s3.mjs` changes, as the two
differ (`TEST_S3_ACCESS_KEY` and `TEST_S3_SECRET_KEY` name other keys). `test/oidc.test.mjs`
runs the whole OpenID Connect round trip against `dev/idp.mjs`, including
discovery, PKCE, state and nonce.
