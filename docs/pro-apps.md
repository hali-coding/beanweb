# Pro apps: company apps with a service of their own

A plain package ([packages.md](packages.md)) is a sandboxed page with no
network. That works for a calculator. It does not work for a CRM, where
everyone in the office should see the same customers. A **Pro app** is a
package with a second half: a **service**. It is a container image that the
organisation's BeanWeb Pro server runs, with its own schema in the Pro
database. The package talks to it through `bw.api`. The Pro server's gateway
checks who is asking before anything reaches the service.

`pkgs/crm/` (the package) and `proapps/crm/` (the service) are the worked
example, the *Mini CRM*: a sales pipeline, customer complaints, and the
companies, contacts and notes behind both. Copy them.

```text
package (sandboxed iframe) ── bw.api ──▶ BeanWeb host ── fetch ──▶ /api/pro/apps/<id>/<path>
  Pro server gateway: signed in? policy allows this app? Origin? service running?
    ── strips cookies, signs X-BeanWeb-Identity ──▶ your service ──▶ schema app_<slug>
```

## The two halves

### The package

Its `manifest.json` has three Pro-specific fields:

```json
{
  "id": "com.acme.crm",
  "version": "1.1.0",
  "editions": ["pro"],
  "permissions": ["backend"],
  "backend": {
    "image": "ghcr.io/acme/beanweb-app-crm@sha256:…",
    "port": 8080,
    "database": true,
    "health": "/health",
    "schemaVersion": 3
  }
}
```

- **`editions: ["pro"]`.** Coffee Shop tags the listing **Pro only**. The
  desktop edition lists it but refuses to install it, both from *Browse* and
  from an upload.
- **The `backend` permission.** This is the consent line the user sees at
  install. Without it, `bw.api` is refused.
- **`backend.image`.** It must be pinned **by digest**, because a tag can be
  re-pointed after an admin has approved it. Commit a placeholder
  (`@sha256:000…0`) and let CI write the pushed digest in with
  `node pkgs/build.mjs --set <id>:backend.image=<ref>@sha256:<digest>`.
  `.github/workflows/proapps.yml` and `packages.yml` do exactly that:
  each image is also tagged `src-<git tree of proapps/<name>>`, and the
  digest written in is that tag's, so a `.pkg` only ever pins the image
  built from the same commit's source. Until that image is pushed, the
  Packages workflow builds but does not publish. The server refuses to
  deploy the placeholder.
- **`database`.** Whether the service gets a schema and a role.
- **`schemaVersion`.** The number of the highest migration the image carries.
  `tests/pkgs.test.ts` keeps the CRM's in step with its folder.

In the package, call the service with:

```js
const { companies } = await bw.api.get('companies')       // parsed JSON; rejects on 4xx/5xx
await bw.api.post('companies', { name: 'Acme' })          // also put / patch / del
const raw = await bw.api.request('GET', 'export.csv')    // { status, contentType, body }
```

The window gets the service's own status, except that a 502 or 504 arrives as a 424:
Cloudflare would replace the body of those.

A path is relative to the service's root. It may carry a query string. It
never carries a scheme, `//`, `..` or a backslash. Bodies are text, at most
256 KiB going in and 1 MiB coming back.

The frame keeps every sandbox rule a plain package has. On top of `prompt()`
and `confirm()` being blocked, **a `<form>` never submits**: without
`allow-forms`, the browser blocks the submission before the `submit` event
fires, so an `onsubmit` handler never runs. Use `bw.ui.sheet`, which handles
Enter, Esc and an error from the service, as `pkgs/crm/main.js` does.

### The service

The service is an HTTP server in a container image. The contract:

| | |
|---|---|
| `CMD serve` (the default) | Serve on `PORT`. Refuse to start while any migration is pending. |
| `CMD migrate` | Apply pending migrations, then exit 0. On failure, exit non-zero and leave the error in stdout or stderr. |
| `GET <health>` | 200 when ready. It needs no identity, because the deployer calls it directly. |
| Environment | `PORT`, `BEANWEB_APP_ID`, `BEANWEB_GATEWAY_SECRET`. With `database`, also `DATABASE_URL` and `DATABASE_SCHEMA`. |
| Filesystem | Read-only, apart from a 16 MB `/tmp`. Keep state in the database. |
| User | Run as a non-root user. The container has no capabilities. |

**Every other request must carry a valid `X-BeanWeb-Identity`.** The gateway
signs one into each request it forwards:

```text
base64url(JSON) "." base64url(HMAC-SHA256(BEANWEB_GATEWAY_SECRET, base64url(JSON)))
JSON: { app, sub, name, displayName, groups, admin, iat }
```

Verify the MAC in constant time. Check that `app` is yours. Check that `iat`
is within a minute of now. Anything else gets a 401. `proapps/crm/identity.mjs`
does all of this in about forty lines with no dependencies; copy it. `sub` is
the stable user id, so key ownership on it. `displayName` is for showing to
people. `admin` is the BeanWeb admin flag, and it is yours to honour or not.
In the CRM, an admin may delete anyone's note.

The gateway has already checked the session and that the user's policy allows
this app (`apps` is `*` or names the id). It forwards only `Content-Type`,
`Accept`, `Accept-Language`, `If-Match` and `If-None-Match`. Cookies and
`Authorization` never reach the service. Answers come back with `nosniff`,
`no-store` and a `sandbox` CSP, so HTML or SVG a service returns never runs
on BeanWeb's origin, even if someone opens the gateway URL directly. A request times out after 15 seconds.

### What the Mini CRM shows

It is small enough to read in one sitting, and it meets most of what an app
shared by an office runs into:

- **Assigning work to a colleague.** A service is told who is asking and
  nothing about anyone else: there is no user list to fetch. The CRM remembers
  each person the first time they open it (`people`, `rememberPerson` in
  `records.mjs`), and those are who a deal can be given to.
- **Two people editing one thing.** Every deal and complaint has a `version`.
  An edit names the one it was based on and gets a 409 if that has moved on.
  The window sends only the fields that were changed, so saving again puts
  your edit on top of theirs rather than undoing it.
- **Rules the service holds, not the window.** A deal is not lost without a
  reason, a complaint is not resolved without saying what was done, and only
  the steps in `NEXT` (`complaints.mjs`) are possible. The window asks
  `GET /options` for the choices rather than carrying a copy of them.
- **Answers that fit.** The bridge refuses anything over 1 MiB, so a timeline
  is cut off by how much text it holds, not only by a number of rows.
- **No polling.** Every call through the gateway counts as the user being
  active. A window that refreshed itself on a timer would keep a session
  alive that the server means to end when nobody is there.

**The pipeline** runs *Incoming → Qualified → Proposal → Negotiation*, then
*Won* or *Lost*. Each stage has its own chance of ending in a sale, which
gives the expected total, and its own number of days a deal may sit with
nothing happening before it is flagged. **Complaints** run *New →
Acknowledged → Investigating* (or *Waiting on customer*) *→ Resolved →
Closed*, with a deadline to acknowledge and another to resolve, both set by
the priority. To change any of these, edit `STAGES` in `deals.mjs`, or `NEXT`
and `PRIORITIES` in `complaints.mjs`. A new stage or status also needs a
migration, because the database checks them too.

## The database

Each app has a schema `app_<slug>` and a login role of the same name. The
slug is derived from the id: `com.beanweb.crm` becomes `crm`. The role owns
the schema, and its `search_path` points there. It is granted nothing in
`public`, where the Pro server keeps every user's desktop, and nothing in
any other app's schema. The deployer creates the role and schema. The password
is derived from `DEPLOYER_SECRET` and handed to the container, and nothing
stores it.

**The SQL ships in the image, not in the package.** A package is installed
per person, so Alice may have 1.2 while Bob has 1.3. The schema is one per
organisation. If migrations rode in the `.pkg`, nothing could settle whose
version the database should be at. In the image, the code and the migrations
it needs arrive together, and the catalogue entry, one package version naming
one digest, is the release.

Migrations follow these rules:

- **Numbered SQL files, forward only.** They are tracked in the schema's own
  `schema_migrations` table and applied one transaction per file, under an
  advisory lock. Never edit a migration that has shipped.
- **Expand, then contract.** Migration N must leave version N-1 of the
  service working: add nullable columns, backfill, and drop only in a later
  release. That makes a rollback (running the previous image) safe. It also
  keeps people who have not yet updated their package working against the
  newer service.
- **A service ignores applied migrations it does not know.** `serve` refuses
  only *pending* ones. So after a rollback, 1.0 runs happily against a schema
  1.1 expanded.

## Deploying, updating, rolling back

An admin does all of this from Coffee Shop. Select the app in *Browse*, then
use the **Service** menu: *Deploy for Organisation…*, *Update Service…*,
*Roll Back to X…* and *Stop Service…*. The detail pane shows the service's
status, and for an admin, the last failure.

1. **The admin asks.** The Pro server takes the service description from the
   `.pkg` in the catalogue folder on disk. It never takes it from the
   browser. It checks the digest and the registry allowlist
   (`APP_IMAGE_PREFIXES`), records the request in `app_backends`, and
   notifies.
2. **The deployer carries it out** (`prodeployer/`), inside **appsd**. appsd
   is a Docker-in-Docker daemon of its own, never the host's Docker. The
   deployer:
   1. checks the image again;
   2. provisions the role and schema;
   3. pulls the image;
   4. **snapshots** the schema with `pg_dump`, keeping the last five per app
      in the `appsd-backups` volume;
   5. runs the new image's **`migrate`** as a one-off job while the old
      version keeps serving;
   6. **only if that job exits 0**, swaps in the new container and waits for
      its health check.
3. **On failure, the version that was working stays.** If the migration
   fails, the old container is left alone. If the new container never becomes
   healthy, the old one is started again. Either way the status becomes
   `failed`, and the admin sees the job's last log lines. A failed request is
   not retried until an admin asks again.
4. **Rollback** deploys the previous image through the same sequence. It
   never runs down-migrations. If a release broke the expand/contract rule,
   restore the step-4 snapshot by hand (deploy/README.md).
5. **Stop** removes the container and keeps the role, the schema and the
   data. Deleting an app's data is always a by-hand step.

**Two layers of update.** The service is shared by the whole organisation;
the package belongs to each person. When the catalogue has a newer version,
an admin sees *Update Service…*. Everyone else sees the package update held,
"waiting for your administrator", until the service is at least that version.
A user can never run a frontend ahead of its backend.

Every container runs from a fixed template:

- read-only root, no capabilities, `no-new-privileges`;
- memory, CPU and process limits;
- never privileged, never a bind mount, never host networking.

Nothing in a manifest or a database row can change these.

## Running one locally

You do not need the deployer to develop an app. Run the service yourself and
point the Pro server at it:

```bash
# the service, against a dev database and schema of its own
cd proapps/crm && npm ci
DATABASE_URL=postgres://… DATABASE_SCHEMA=app_crm node main.mjs migrate
DATABASE_URL=postgres://… DATABASE_SCHEMA=app_crm PORT=8095 \
  BEANWEB_APP_ID=com.beanweb.crm BEANWEB_GATEWAY_SECRET=<32+ chars> node main.mjs serve

# the Pro server, forwarding that app to it
APP_UPSTREAMS=com.beanweb.crm=http://localhost:8095 APP_UPSTREAM_SECRET=<the same secret> npm run dev
```

Then install the package (`node pkgs/build.mjs crm`, then *File → Install
from This computer…*). `GET /api/pro/apps` lists a static upstream with the
version `external`.

To exercise the whole deploy path, start the stack with
`docker compose --profile apps up -d` and `APP_DEPLOY=on`. A local registry
is easiest: run one on the `apps` network, and give appsd
`--insecure-registry`. `deploy/README.md` has the operator's side.
