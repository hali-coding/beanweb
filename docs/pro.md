# BeanWeb Pro in a small office

BeanWeb Pro is the BeanWeb desktop with accounts. The apps, the look and the
virtual disk are the same as in the desktop edition. The difference is that
everyone signs in, each person's desktop is kept on a server you run, and
the company decides which apps each group of people gets.

This guide is for whoever sets it up for an office of a few to a few dozen
people. [proserver/README.md](../proserver/README.md) is the full reference
for every setting and route, and [deploy/README.md](../deploy/README.md) is
how BeanWeb's own hosted instances are deployed.

## What you get

- **One sign-in, from the identity provider you already have.** Okta, Entra
  ID, Google Workspace, Keycloak or any other OpenID Connect provider. Small
  offices without one can keep names and passwords on the BeanWeb server
  instead.
- **A desktop that follows each person.** Their files, settings, pinned
  icons and installed apps are stored per user in Postgres. They get the same
  desktop on any machine they sign in from.
- **A shared drive.** One folder, `/shared`, that everyone allowed to use it
  sees on their own desktop, with the same files in it. See
  [The shared drive](#the-shared-drive).
- **S3 buckets as drives.** An organisation's, for everyone or for some groups,
  and people's own, each a folder in the root. See [S3 drives](#s3-drives).
- **Groups and policies.** A policy decides which apps a group's members
  see, whether they may install packages, factory-reset their desktop or
  shut it down, and what opens when they sign in.
- **A guest desktop** for a shared screen, such as a reception PC or a
  meeting room. It needs no account and keeps nothing by default.
- **A Linux shell for those who need one**, each in a container of their own on
  the server. Off until you turn it on. See [BeanContainer](#beancontainer).
- **A place for internal apps.** A `.pkg` dropped into the Coffee Shop
  catalogue appears in everyone's *Browse* tab, sandboxed like any other
  package.

The Claude app is never offered in Pro: an API key kept in one browser
cannot roam and should not sit in a page on a shared host.

## How it fits together

```text
browser ──https──> reverse proxy (nginx)
                    ├─ /                 dist-pro/       static files from `npm run build:pro`
                    ├─ /api/pro/         proserver       Node, on a loopback port
                    │                      └─ Postgres   in the same compose project, no published port
                    └─ /api/coffeeshop   coffeeshop/     optional package catalogue
```

Everything is served from **one origin**. The session is an HttpOnly cookie
scoped to `/api/pro`, and the server refuses any write whose `Origin` is not
the address in `PUBLIC_ORIGIN`. So the static site and the API must sit
behind the same hostname. The proxy needs three locations:

- `/` serves `dist-pro/`, falling back to `index.html` for any path that is
  not a file. It should also send the `Connection-Allowlist` header, copied
  from the example below: it stops a hostile package sending data out in the
  name of a host, in Chrome and Edge. Everything works without it.
- `/api/pro/` is proxied to the server's loopback port with
  `client_max_body_size 16m`. A package upload is up to 12 MiB, and nginx's
  default 1 MiB limit makes every install fail.
  For [BeanContainer](#beancontainer) it must also pass WebSockets, or the
  window says *Connecting…* and never does:

  ```nginx
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $connection_upgrade;
  proxy_read_timeout 60s;   # anything above 25 s
  ```

  with this beside the `server` block:
  `map $http_upgrade $connection_upgrade { default upgrade; '' close; }`.
- `/api/coffeeshop` is proxied to the catalogue, if you run one.

`deploy/nginx/beanweb-pro.halicode.com` is BeanWeb's own hosted site and
shows all three. Use it as an example rather than a file to copy: it
includes snippets that exist only on that host, one of which turns away
any visitor who does not arrive through Cloudflare.

`proserver/docker-compose.yml` runs the server and its database. The
database has no published port and the server binds to `127.0.0.1`, so the
proxy is the only way in.

## A worked example

Example Ltd has 25 people on Okta, an office manager who
looks after IT, and a PC in reception that visitors use. They want:

- staff to get every app and install what they like;
- the office manager to be an admin;
- the reception PC to show a guest desktop with Tracker and StyledEdit and
  nothing else, where nobody can install, reset or shut down, and nothing a
  visitor types is kept.

### 1. Register BeanWeb with the identity provider

Create an OpenID Connect *web application* in Okta. Its redirect URI is
`https://desk.example.com/api/pro/auth/okta/callback`, where `okta` is the
provider id used below. Create two groups for BeanWeb, `beanweb-staff` and
`beanweb-admins`, and have the provider send them in a `groups` claim.
Okta sends no groups until you add that claim; the clicks are in
[deploy/README.md](../deploy/README.md#one-time-setup-per-environment-test-shown).

Group names are whatever strings arrive in the claim. Entra ID sends group
object IDs rather than names unless it is configured otherwise, and Google
sends no groups claim at all. With Google, add people to groups through
the admin API instead (memberships given there are kept across sign-ins), or
leave everyone with the same policy.

### 2. Configure the server

`.env` sits beside `docker-compose.yml`, is `chmod 600`, and is never
committed. `proserver/.env.example` is the template.

```bash
PORT=8090
PUBLIC_ORIGIN=https://desk.example.com
DB_PASSWORD=…                         # openssl rand -hex 24
SESSION_SECRET=…                      # openssl rand -base64 48
DRIVES_KEY=…                          # openssl rand -base64 32; optional, for S3 drives

AUTH_PROVIDERS=okta,guest

AUTH_OKTA_KIND=oidc
AUTH_OKTA_LABEL=Log in with Okta
AUTH_OKTA_ISSUER=https://example.okta.com/oauth2/default
AUTH_OKTA_CLIENT_ID=…
AUTH_OKTA_CLIENT_SECRET=…
AUTH_OKTA_SCOPES=openid profile email groups
AUTH_OKTA_DOMAINS=example.com
AUTH_OKTA_REQUIRE_GROUPS=beanweb-staff,beanweb-admins

AUTH_GUEST_KIND=anonymous
AUTH_GUEST_LABEL=Visitor
AUTH_GUEST_GROUPS=visitors
AUTH_GUEST_PERSIST=false

# The first Administrator: whoever signs in from this group while there is none.
BOOTSTRAP_ADMIN=group:beanweb-admins
```

What people may do is not in this file. It is kept in the database, as **policies**
with names. *Everyone* is the one each signed-in person has, the guest included,
and on a new server it is wide open: every app, installing, resetting, shutting
down, and the shared drive (which a guest never gets). Any other policy is given
to groups, and decides only what it says, in place of Everyone's. So here staff
need nothing, and the visitor gets a policy that takes things away (step 5).

Every visitor at this address, not only the reception PC, sees the
*Visitor* button. That is acceptable here because a guest gets two apps and
keeps nothing.

### 3. Start it

```bash
cd proserver && docker compose up -d --build     # the server and Postgres
cd .. && npm ci && npm run build:pro            # the client, into dist-pro/
```

Put `dist-pro/` in the web root, install the proxy site, and start
`coffeeshop/` too if you want a catalogue. Then check that
`https://desk.example.com/api/pro/health` answers `{"ok":true}`.

### 4. Sign in as the admin

The office manager is in `beanweb-admins`, so the group becomes Administrators
when they first sign in. With local accounts, make the first one on the server
instead (`accounts.mjs add <name> --role administrator`). Administrators get every
app and every switch whatever the policies say.

There are narrower roles too: a **user manager** looks after accounts and groups,
a **policy manager** decides what people may do, and an **auditor** sees
everything and changes nothing. None of them can change an Administrator or give
anyone a role. **BeanContainer** is a role as well, and gives its holder a Linux
shell and nothing to manage. [proserver/README.md](../proserver/README.md#roles)
has the rules.

A group named in someone's `groups` claim is created the first time a member
signs in. To set a policy before then, create the group yourself (below).

### 5. Decide what everyone gets, and give staff more

Open **Organization** from the Be menu. It is there for anyone with a role, and
greys what their role does not allow.

- **Policies** starts with *Everyone*. Leave it open, or narrow it if most people
  should have less.
- Choose *New Policy…* and call it `Reception`. Every setting starts as *Same as
  Everyone*. Under *Apps* choose *Only these*, then *Remove All*, and
  add Tracker and StyledEdit; say no to installing, resetting and shutting down;
  and add StyledEdit under *Opens at login*. An installed package is added by its
  identifier, such as `com.example.crm`. Save.
- On its *Groups* tab, add `visitors`. A group appears when its first member
  signs in. To prepare one earlier, make it under **Groups** with *New Group…*,
  named exactly as the provider sends it.

**Do this before the address is known to strangers**: until the visitor has a
policy, *Visitor* gets what everyone gets. The same can be given from the group's
side, on its *Policies* tab. BeanContainer is not here: it is a role, on the
*Roles* tab.

A person's own Properties has *Effective Policy*, which says what they may do
and which policy decides it. People see a change when they next log in or reload.

### 6. Keep a way back in

Add a local account for the day the identity provider is down (`local` in
`AUTH_PROVIDERS`), and know this command, which makes someone a working
Administrator again whatever has been changed, disabled or locked:

```bash
docker compose exec proserver node accounts.mjs rescue <name>
```

[proserver/README.md](../proserver/README.md#command-line-and-the-way-back-in)
has the rest of them.

## Policies, precisely

Everyone's policy has every setting. Any other has the ones it decides, and for
the rest its groups follow Everyone's, also when that changes later. A person in
several groups may have several policies; where two decide the same setting, the
more generous one holds, and Everyone's does not count for it.

| Setting | Meaning | Where two policies decide it |
|---|---|---|
| `apps` | `"*"` for every app, or a list of app ids | Both lists together; `"*"` beats a list |
| `allowInstall` | May install and remove packages | On if either turns it on |
| `allowFactoryReset` | May wipe their own desktop | On if either turns it on |
| `allowShutdown` | *Restart* and *Shut Down* appear in the Be menu | On if either turns it on |
| `allowOwnDrives` | May add S3 buckets of their own as drives | On if either turns it on |
| `sharedDrive` | `none`, `read` or `write` | The most that either gives |
| `startup` | App ids opened at sign-in, or `"own"` for the person's own *Launch at Startup* list | Both lists are opened; a list beats `"own"` |

Five things catch people out:

- **A policy can take away.** Putting someone in a group whose policy lists three
  apps leaves them those three. *Effective Policy* on a person says why.
- **A guest's "every app" stops at Pro apps' data.** A service such as the CRM
  answers a guest only if a policy names that app.
- **Every app does not include BeanContainer.** Only the BeanContainer role does.
- **An app list hides packages too.** An installed package registers under
  its own id (`com.example.timesheets`). Under a policy that lists apps, it
  installs but never appears unless that id is on the list. Give a group that
  may install every app, or list the package ids.
- **The client hides; the server enforces.** An app a policy leaves out is
  not registered, so it is in no menu, icon or folder. But every app is code
  already in the page, so treat the app list as tidiness, not access control.
  What the server enforces: each session reaches only its own records,
  package uploads are refused without `allowInstall`, a guest that does not
  persist cannot write at all, the shared drive is served only to those who
  may read it and changed only by those who may write, and every admin route
  checks for the role it needs.

The app ids are `tracker`, `terminal`, `styledit`, `draw`, `basic`, `pulse`,
`preferences`, `coffeeshop`, `tetris` and `beanchallenge`, plus the id of any
installed package. About BeanWeb, About Packages and BASIC's screen window
are always allowed, because they follow the apps that open them.

## The shared drive

Everyone who may use it has a **shared** icon on the desktop and a `/shared`
folder in Tracker, Terminal and every file panel. They all see the same files.
What one person saves reaches the others' desktops within a few seconds.

**Who gets it.** `sharedDrive` in Everyone's policy is what anyone signed in may
do with it, and is `write` until you change it. For a drive only some people can
use or change, set that to `none` or `read` and give their group a policy with more.
A guest from an anonymous provider never gets it, whatever the policies say.
Administrators always may write.

**Two people, one file.** A save is refused if someone else saved the file
after you opened it. The editor then says who, and offers to replace their
version, save yours as a copy, or cancel. StyledEdit and BASIC also follow
along: a file you have open and have not changed shows the newer version by
itself. Draw does not, so a drawing that is already open stays as it was until
you open it again. Deleting a folder is refused if somebody has just added to
it.

**Moving files there.** Save straight into `/shared`, drop files from your
computer onto its window, or right-click something of your own and choose *Copy
to Shared Drive*. *Copy to My Documents* goes the other way.

Some limits to know about:

- **It is one drive with one permission.** There are no private folders on it.
  Anyone who may write can change or delete anything.
- **There is no undo.** It has no trash and no older versions. A deleted file
  comes back only from a database backup.
- **Text only**, like the rest of the desktop: documents, drawings, programs.
  A file may be up to 2 MiB, and the drive up to `SHARED_QUOTA_BYTES` (16 MiB).
  Each open desktop holds a copy of all of it, so raise that with care.

## S3 drives

A bucket on Amazon S3, Cloudflare R2, MinIO, RustFS or another server that speaks
S3, shown in the root as a folder by the name you give it.

**Turning it on.** Set `DRIVES_KEY` in `.env` to 32 random bytes in base64
(`openssl rand -base64 32`) and restart the server. Without it there are no drives.
**Keep a copy of this key apart from the database backups.** It is what the
buckets' keys are encrypted with. If it is lost, every drive has to be given its
keys again; whoever has both it and a backup has the keys.

**An organisation's drive.** *Organization → Drives → New Drive…*, for Administrators.
Say who has it: everyone, or groups, each to read or to change. People get a new
one the next time they log in.

**One of your own.** *Preferences → Drives → Add Drive…*, or *Add Drive…* on a
right-click in the root. Only you can open it. An Administrator can see that it
is there, and remove it, and not what is in it. The policy setting *Add S3 buckets
as drives of their own* turns this off, and is on until you change it.

**What to fill in.**

| | Amazon S3 | Cloudflare R2 | MinIO, RustFS |
|---|---|---|---|
| Endpoint | `s3.<region>.amazonaws.com` | `<account id>.r2.cloudflarestorage.com` | its address |
| Region | the bucket's | `auto` | `us-east-1`, unless it was changed |

Use keys that reach this one bucket and nothing else, and *Only this folder in it*
to show a part of it. *Test Connection* says whether they work before anything is
kept. It writes a small file and deletes it again, unless the drive is read only.

**The keys** are encrypted before they are stored, each bound to its drive, its owner
and its endpoint. They are never sent to a browser again: all that is shown is the
end of the key's id. The server makes every request to the bucket itself. Changing the endpoint
means entering the keys again.

**Where a drive may be.** Only public `https` addresses, or anyone could use the
server to look around its own network. To allow a storage server of yours, put its
exact address in `DRIVES_ALLOWED_ENDPOINTS`, such as `http://10.0.0.5:9000`. The bucket's name
always goes in the path there. An endpoint without `http://` in front is taken to be
`https`, and its certificate has to be one the server trusts.

Some limits to know about:

- **Text only, to open**, and up to 2 MiB a file. Anything else can be downloaded
  with *Export…*.
- **It is read when you look.** A folder is fetched when it is opened, and again
  with *Refresh*. What others change does not appear by itself.
- **Two people, one file** works as on the shared drive: a save is refused if the file
  has changed since you opened it. A storage server that cannot check this makes
  the drive read only. MinIO checks a save, but not a deletion or a new name, so there a
  change made in the same instant as one of those can be lost.
- **Folders can be made, and deleted when they are empty, but not renamed.**
- **Not inside BeanContainer.**
- Removing a drive, resetting a desktop or deleting a user leaves what is in the
  bucket alone.

## BeanContainer

A window with a Linux shell in it, for people who would otherwise ask for a
virtual machine. Each person has one container running Ubuntu 26.04, with
`sudo`, `ssh`, `git`, `vim`, Python and the usual network tools, reached from whichever browser they sign in from. Closing the window or
logging out leaves it running, and opening it again returns to the same shells.

**Tabs.** The **+** beside the tabs, or *Container → New Tab*, opens another shell in the
same container, with the same files and programs. Shift and the left and right arrows
move between them. Closing a tab asks first, and then ends its shell and what runs in
it, in the background too; `exit` closes it without asking. Closing the *window* ends nothing. *New Tab* stops at twelve, but a
window that finds more shells running shows them all. *Stop* leaves no tab until *Start*.

**Turning it on.** Set `BEANCONTAINER=on` and a `CONTAINER_SECRET` in `.env`,
start the server with the `shells` profile
(`docker compose --profile shells up -d --build`), then add **BeanContainer** on
the *Roles* tab of a person or a group, or by opening the role under *Roles*,
which also lists everyone who holds it. Only an Administrator can. Or on the server:

```bash
docker compose exec proserver node accounts.mjs grant group:<name> beancontainer
```

Administrators have it as soon as it is on. A guest never does. The first start takes a
few minutes, while the server builds the image.

**What is kept.** The account in the container has the person's BeanWeb name.
Their files and installed software stay until they choose *Container → Reset…*,
which also gives them the newest image. **What they put in `~/storage` survives
that too**, and goes only with a factory reset of their desktop or when the user
is deleted. The shared drive is not reachable from the container.

**How long it runs.** Each person chooses, in *Container → Preferences…*, how long their
container runs once they have closed the window: from 30 minutes to until they stop
it, and two hours if they never choose. When that time is up, or they choose
*Container → Stop…*, running programs end and the files stay. **None of it is in the nightly
backup**, so work that matters belongs in a repository or on another machine.

**Before you give it to anyone:**

- They can run any program, and reach the internet from your server's address.
  They cannot reach the database, each other, or your private network.
- Each has 1 GB of memory, one CPU, 5 GB of disk and 5 GB of storage, and four can run at once.
  Nobody's container is stopped to make room: a fifth person is refused. An Administrator
  can change the memory and the number (below).
  [proshell/README.md](../proshell/README.md) has the settings.
- It runs in a privileged container with gVisor inside it. That is a strong
  boundary and not a perfect one, so give it to people you would trust with an
  account on the machine.

**Seeing to them.** *Organization → Containers* lists every container that is running:
whose it is, how many tabs are open on it, and how long it keeps running. An
Administrator can choose *Stop…* there, which ends what runs in it and keeps the files.
*Limits…* sets how many may run at once and the memory for each. The two together
have to fit in `SHELLSD_MEMORY`, which only the server's `.env` can change. Lowering
them stops nobody: a container gets its new memory the next time it starts. Both are
in the log.

**Leaving it out altogether.** It does nothing until you turn it on. If a server
must not be able to offer a shell at all, build without it:

```bash
echo WITH_BEANCONTAINER=false >> proserver/.env    # the server's image; then `up -d --build`
WITH_BEANCONTAINER=false npm run build:pro         # the web client
docker build -f docker/Dockerfile --build-arg EDITION=pro --build-arg WITH_BEANCONTAINER=false .
```

It is `true` unless set. The server's is the one that counts: its code for
reaching containers is then not in the image, and `BEANCONTAINER=on` makes it
refuse to start. The client's removes the app and its terminal from the page.

It is not usable in the all-in-one `halicode/beanweb-pro` image, which has no Docker.

## Choosing how people sign in

| Provider kind | Use it for | Notes |
|---|---|---|
| `oidc` | Anyone with Okta, Entra ID, Google Workspace, Keycloak… | Groups come from the provider's claim and are refreshed at every sign-in. PKCE, state and nonce are handled by `openid-client`. |
| `local` | An office with no identity provider | Accounts are managed through the admin API, or on the server with `accounts.mjs`. Passwords are scrypt-hashed and repeated failures lock the account. There is no sign-up page and no self-service password change yet. |
| `anonymous` | A shared screen: reception, a meeting room, a demo | Everyone signing in this way is the same user. With `PERSIST=false` (the default) nothing is kept, on the server or in the browser. `AUTH_AUTO_LOGIN` skips the login screen entirely. |

You can offer more than one. The login screen asks for a name first, then
picks the way in: an email domain listed in `AUTH_<ID>_DOMAINS`, else a local
account with that name, else `AUTH_DEFAULT`. A guest provider is a button
beside that first step. `AUTH_<ID>_REQUIRE_GROUPS` turns away anyone not in
one of the named groups, so a company-wide identity provider does not
automatically mean company-wide access.

## Roaming desktops

- **What is stored.** Each person's records (the disk, settings, Bean
  Challenge progress, the package index) are versioned rows in
  `user_state`, and installed packages' files are in `user_payloads`.
  Default quotas are 16 MiB and 64 MiB per person
  (`STATE_QUOTA_BYTES`, `PAYLOAD_QUOTA_BYTES`).
- **Two tabs, one desktop.** Every write carries the version it was based
  on, and a stale write is refused. The tab that lost is told to reload
  instead of silently overwriting what the other one saved.
- **Log Out** quits every window the way Shut Down does, so unsaved work
  gets its prompt. It then saves everything and ends the session. If the
  save fails, it asks whether to stay signed in or leave without those
  edits.
- **Sessions** last 12 hours, or 2 hours idle (`SESSION_HOURS`,
  `SESSION_IDLE_MINUTES`). Only a hash of the session token is stored.
- **Backups.** `deploy/backup/` is a nightly `pg_dump` per database on a
  systemd timer, kept for 14 days. It sits on the same disk as the database,
  so copy it somewhere else as well. The Postgres volume *is* everyone's
  desktop: never `docker compose down -v`.

## Internal apps

Write the app as a package ([docs/packages.md](packages.md);
`node pkgs/build.mjs init <dir>` starts you with one that already works)
and put the `.pkg` in the directory `coffeeshop/` scans. It shows up in
*Browse* within 30 seconds. People whose policy allows installing install it
from there, and their desktop keeps it from then on.

Know the sandbox before you plan an app around it. A package runs on an
opaque origin with `connect-src 'none'`. It **cannot make network requests**,
including to your own company's systems. It can read and write files only in
its own folder, plus a document the user opens with it. That suits forms,
calculators, editors and checklists that work on files.

For an app the whole office shares, such as a CRM or a stock list, write a
**Pro app** instead ([pro-apps.md](pro-apps.md)). That is a package plus a
container image the Pro server runs, with its own schema in the Pro database.
The package reaches its service through the server, signed in as the person
using it. An admin deploys, updates and rolls back the service from Coffee
Shop's *Service* menu. `pkgs/crm/` with `proapps/crm/` is a working example:
a CRM with a sales pipeline, customer complaints with deadlines, companies and
contacts.
Deploying needs the `apps` profile on the server (deploy/README.md).

## Not built yet

- Custom roles. The four there are cover managing people, policies, both, and
  only looking.
- Pushing a package to a group from the catalogue. Today each person installs
  their own, so a package cannot be waiting on a guest desktop that does not
  persist.
- Idle auto-logout and a single-app kiosk mode.
- Self-service password changes for local accounts.
- Per-file sync of each person's own disk. Today it is written whole. (The
  shared drive is per file.)
- Permissions per folder, a trash and older versions on the shared drive.
- A top-level Content-Security-Policy on the Pro hosts.
- Claude through a server-side proxy holding an organisation key.
