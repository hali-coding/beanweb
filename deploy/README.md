# Deploying BeanWeb

Both targets run on **sysweb1**, a host shared with other sites:

| Target | Host | Web server | Deploy user | Backend port |
|---|---|---|---|---|
| test — `beanweb-test.halicode.com` | sysweb1 | nginx | `ci` | `127.0.0.1:8081` |
| prod — `beanweb.halicode.com` | sysweb1 | nginx | `ci` | `127.0.0.1:8080` |

Each GitHub environment (`test`, `production`) has its own deploy key, and
both deploy from `main` only. `production` also waits for an approval on
every run (*Review deployments* on the run, or `gh run view <id>` and approve
in the browser). Its key is root on a shared host, so a prod deploy is
never one person typing `gh workflow run` from a branch.

Both domains sit behind Cloudflare's proxy. The origin IP lives in two places
only: the Cloudflare DNS record and the GitHub environment secret `SERVER_IP`.

CI does the deploys (`.github/workflows/deploy-*.yml`). What CI does **not** do
is touch `/etc`: the nginx config, the certificate and sudoers are installed by
hand, once, from this directory.

## Names BeanWeb claims on sysweb1

Check these for collisions before installing — the host is shared.

| Kind | Name |
|---|---|
| Static roots | `/var/www/beanweb-test`, `/var/www/beanweb` |
| Coffee Shop source | `/var/www/beanweb-coffeeshop-test`, `/var/www/beanweb-coffeeshop` |
| Package catalogue | `/var/www/beanweb-pkgs` (read-only mount, shared by test and prod) |
| Ports | `127.0.0.1:8081` test, `127.0.0.1:8080` prod |
| Compose project | `beanweb-coffeeshop-test`, `beanweb-coffeeshop` |
| nginx | `sites-available/beanweb.halicode.com` and `beanweb-test.halicode.com`, logs `beanweb.*` and `beanweb-test.*` (`vhost` format) |
| Certificate | `--cert-name beanweb-test` and `beanweb`, challenge webroot `/var/www/letsencrypt` |

## One-time setup for test on sysweb1

```bash
# paths, owned by the deploy user
sudo mkdir -p /var/www/{beanweb-test,beanweb-coffeeshop-test,beanweb-pkgs}
sudo chown ci /var/www/{beanweb-test,beanweb-coffeeshop-test,beanweb-pkgs}   # ci's primary group is sudo
```

On sysweb1 `ci` already has passwordless sudo for everything and is in the
`docker` group, so no sudoers entry is needed. That also means the `test`
environment's `SERVER_KEY` is a root key for the whole host -- fine while every
site on it is yours; if that changes, move BeanWeb to its own user with a
sudoers line for `nginx -t` / `systemctl reload nginx` and a root-owned
wrapper for compose, and change `remote_user` in the two test workflows.

The package catalogue is filled by CI, not by hand: on main, the **Packages**
workflow's `publish` job uploads the `.pkg` files it built and verified into
`/var/www/beanweb-pkgs` and checks their SHA-256 on the server. It runs when
`pkgs/` or the format changes; to fill an empty catalogue, run it by hand from
main (`gh workflow run packages.yml --ref main`). It never deletes: a package
dropped from `pkgs/` stays listed until someone removes the file on the
server, which is also how a package *not* built from `pkgs/` can live there.
A Pro app's `.pkg` is held back until the **Pro app images** workflow has
pushed the image built from the same source (its `src-<tree>` tag); Packages
runs again by itself when that workflow finishes. The first time after this rule
landed, images pushed before it carry no such tag, so run Pro app images once
by hand from main (`gh workflow run proapps.yml --ref main`).

### The host layer these files depend on

The site files here are short because the shared parts live on sysweb1 in
Ubuntu's own layout, maintained outside this repo (the `sysweb1` skill on the
maintainer's machine holds the sources and the install scripts):

| On sysweb1 | What it does |
|---|---|
| `sites-available/catch-all` | the only `default_server`. Port 80 for **every** hostname: Let's Encrypt challenges, then 301 to https. Port 443 for unknown names: TLS handshake refused. Site files therefore have no port-80 block. The package's `default` site is disabled, its file left in place. |
| `snippets/https.conf` | `listen 443 ssl` (v4 + v6), `http2 on`, challenges on 443 too, `server_tokens off` |
| `snippets/cloudflare.conf` | real visitor IPs (`snippets/cloudflare-realip.conf`) and the origin lock: anything not from Cloudflare's edge or loopback is closed with `444` -- no status, headers or page |
| `snippets/static-spa.conf` / `static.conf` | SPA fallback + cache headers / plain static files |
| `snippets/proxy.conf` | headers, HTTP/1.1 and WebSocket upgrade for a `proxy_pass` to a container |
| `conf.d/sysweb1.conf` | `log_format vhost`, gzip types, TLS session cache, the `$connection_upgrade` map |
| `conf.d/cloudflare-geo.conf` | the `$from_cloudflare` map. It keys on `$realip_remote_addr`: the real-IP rewrite runs before access checks, so a plain `allow`/`deny` of Cloudflare's ranges would refuse every visitor |

**The origin is anonymous to direct visitors.** Hit by IP or by the
machine's own name (`sysweb1.halicode.com`) instead of through Cloudflare:

| Request | Response |
|---|---|
| `http://5.135.7.243/`, `http://sysweb1.halicode.com/` (any path) | connection closed, empty reply |
| `https://5.135.7.243/`, `https://sysweb1.halicode.com/` | TLS handshake refused, no certificate shown |
| `https://` with a real site's name forced to the IP | that site's certificate, then the connection is closed |

The last row is the one thing a direct hit can learn, and only for a name it
already knows -- a server cannot withhold its certificate from a client that
asks for it by name. Through Cloudflare, the `Server` header is Cloudflare's
and error pages say only `nginx` (`server_tokens off` per server block).

`nginx.conf` and `sites-available/default` are the package's and are not
edited. `/root/README-letsencrypt.txt` on the box explains certificates.

### Certificate (Let's Encrypt, HTTP-01 webroot)

The catch-all answers challenges for any name, so a certificate can be issued
as soon as the Cloudflare record points at sysweb1 -- before the site file
exists:

```bash
sudo certbot certonly --webroot -w /var/www/letsencrypt \
  --cert-name beanweb-test -d beanweb-test.halicode.com \
  --deploy-hook 'systemctl reload nginx'
sudo certbot renew --dry-run --no-random-sleep-on-renew --cert-name beanweb-test
```

`certbot.timer` renews it, and the deploy hook reloads nginx afterwards.

### nginx site file

`deploy/nginx/<hostname>` is installed as
`/etc/nginx/sites-available/<hostname>` and symlinked into `sites-enabled/`,
then `nginx -t` and a **reload** (never a restart -- other sites share this
nginx). The skill's `install-site.sh` does exactly that, with a backup of
`/etc/nginx` and an automatic restore if the test fails:

```bash
install-site.sh deploy/nginx/beanweb-test.halicode.com
```

A site file that changed in the repository has to be installed again the same
way: no deploy does it. That includes the `Connection-Allowlist` header, which
closes a way out for packages (`src/lib/packages/connections.ts`). To check it:

```bash
curl -sI https://beanweb-test.halicode.com/ | grep -i connection-allowlist
```

Then set Cloudflare's SSL mode to **Full (strict)**.

### Deploy key and secrets

```bash
ssh-keygen -t ed25519 -C beanweb-test-deploy -f beanweb_test_deploy -N ''
# append beanweb_test_deploy.pub to ~ci/.ssh/authorized_keys on sysweb1
gh secret set SERVER_IP  --env test --body 5.135.7.243
gh secret set SERVER_KEY --env test < beanweb_test_deploy
```

Leave the `production` secrets alone until prod moves.

## Prod

Prod is the same setup with `deploy/nginx/beanweb.halicode.com` (root
`/var/www/beanweb`, backend `127.0.0.1:8080`, cert name `beanweb`) and the
`production` environment's own key. Both prod workflows stay manual
(`workflow_dispatch`): `gh workflow run deploy-prod.yml` and
`gh workflow run deploy-coffeeshop-prod.yml`.

The reusable workflows still carry an `apache` branch and defaults that match
the legacy Apache box, kept only as a way back while that box still exists.
Once it is decommissioned, drop the branch and make the sysweb1 values the
defaults.

## BeanWeb Pro

The multi-user edition gets two hosts of its own on sysweb1, beside the
desktop edition's two:

| Target | Host | Static root | Pro server | Coffee Shop |
|---|---|---|---|---|
| test | `beanweb-pro-test.halicode.com` | `/var/www/beanweb-pro-test` | `127.0.0.1:8084`, compose `beanweb-pro-test` | the existing `127.0.0.1:8081` |
| prod | `beanweb-pro.halicode.com` | `/var/www/beanweb-pro` | `127.0.0.1:8085`, compose `beanweb-pro` | the existing `127.0.0.1:8080` |

Ports 8082 and 8083 are another project's; 8084/8085 were free on
2026-12-03 -- check `ss -ltn` again before installing.

Pro reuses the `test` and `production` GitHub environments: it is the same
project, deployed by the same key. Its workflows:

| Workflow | Does |
|---|---|
| `deploy-pro-test.yml` / `deploy-pro-prod.yml` | `npm run build:pro`, rsync `dist-pro/` to the static root |
| `deploy-proserver-test.yml` / `deploy-proserver-prod.yml` | test `proserver/` against Postgres, rsync it, `docker compose up -d --build`, wait for healthy |

The two test workflows only run on a push to main once the repository
variable `PRO_DEPLOY_ENABLED` is `true` -- until the setup below is done they
would fail on every push. Both run by hand at any time; prod is manual only.

### Names Pro claims on sysweb1

| Kind | Name |
|---|---|
| Static roots | `/var/www/beanweb-pro-test`, `/var/www/beanweb-pro` |
| Server source + `.env` | `/var/www/beanweb-proserver-test`, `/var/www/beanweb-proserver` |
| Ports | `127.0.0.1:8084` test, `127.0.0.1:8085` prod |
| Compose projects | `beanweb-pro-test`, `beanweb-pro` (each with its own `db` container and `pgdata` volume) |
| nginx | `sites-available/beanweb-pro-test.halicode.com`, `beanweb-pro.halicode.com`; logs `beanweb-pro-test.*`, `beanweb-pro.*` |
| Certificates | `--cert-name beanweb-pro-test`, `beanweb-pro` |

### One-time setup, per environment (test shown)

1. **DNS.** A proxied Cloudflare A record `beanweb-pro-test` -> `5.135.7.243`.
2. **Directories.**
   ```bash
   sudo mkdir -p /var/www/{beanweb-pro-test,beanweb-proserver-test}
   sudo chown ci /var/www/{beanweb-pro-test,beanweb-proserver-test}
   ```
3. **Certificate**, once the record reaches the box:
   ```bash
   sudo certbot certonly --non-interactive --webroot -w /var/www/letsencrypt \
     --cert-name beanweb-pro-test -d beanweb-pro-test.halicode.com \
     --deploy-hook 'systemctl reload nginx'
   ```
4. **Site file:** `install-site.sh deploy/nginx/beanweb-pro-test.halicode.com`.
5. **The identity provider.** Test uses **local accounts** instead
   (`AUTH_PROVIDERS=local`), so this step is for prod -- or for test, if it
   moves to Okta later. In Okta: *Applications -> Create App
   Integration -> OIDC -> Web Application*, grant type *Authorization Code*,
   sign-in redirect URI
   `https://beanweb-pro-test.halicode.com/api/pro/auth/okta/callback`
   (the path segment is the provider id in `AUTH_PROVIDERS`). Assign the
   people or groups who may use it.

   **Okta sends no groups until you ask it to.** On the authorization server
   (*Security -> API -> Authorization Servers -> default -> Claims*) add a
   claim named `groups`, included in the *ID Token*, value type *Groups*,
   filter e.g. *Starts with* `beanweb-` -- and add `groups` to
   `AUTH_OKTA_SCOPES` if the claim is tied to a scope. Without it every user
   arrives with no groups, which is everyone's policy and no Administrator.
6. **The server's `.env`**, from `proserver/.env.example`, never committed:
   ```bash
   cd /var/www/beanweb-proserver-test
   install -m 600 /dev/null .env && $EDITOR .env
   # PORT=8084, PUBLIC_ORIGIN=https://beanweb-pro-test.halicode.com,
   # DB_PASSWORD=$(openssl rand -hex 24), SESSION_SECRET=$(openssl rand -base64 48),
   # the AUTH_OKTA_* values from step 5, BOOTSTRAP_ADMIN=group:…
   ```
   For S3 drives add `DRIVES_KEY=$(openssl rand -base64 32)`, and keep a copy of it
   somewhere other than the database backups: they hold what it encrypts.
   The deploy refuses to run without the file, and excludes it from `rsync --delete`.
   Losing `DB_PASSWORD` does not lose data -- the volume keeps it -- but the
   server cannot connect until the old one is back.
7. **Deploy:** `gh workflow run deploy-proserver-test.yml` then
   `gh workflow run deploy-pro-test.yml`, and once both are green set
   `gh variable set PRO_DEPLOY_ENABLED --body true`.
8. **With local accounts, the first one.** Nobody can sign in until an
   account exists, and the password is typed on the server, never passed
   around:
   ```bash
   ssh -t ci@sysweb1.halicode.com
   cd /var/www/beanweb-proserver-test
   docker compose -p beanweb-pro-test exec proserver node accounts.mjs add <name> --role administrator
   ```

**Before deploying the version with roles** (migration 006) to a host that ran an
earlier one, put `BOOTSTRAP_ADMIN` in its `.env` and take out `ADMIN_GROUPS`,
`ADMIN_SUBJECTS` and `DEFAULT_*`. It drops groups, memberships and policies, and
until someone matching signs in nobody is an Administrator. With local accounts,
run `accounts.mjs rescue <name>` after the deploy instead. Take a backup first
(`deploy/backup/`): the previous server cannot run on the new schema.

If nobody can get in, `accounts.mjs rescue <name>` is the way back
(proserver/README.md).

Verify as for any sysweb1 site, plus:

| Check | Expect |
|---|---|
| `curl https://beanweb-pro-test.halicode.com/api/pro/health` | `{"ok":true}` |
| `curl https://beanweb-pro-test.halicode.com/api/pro/auth/providers` | the configured providers |
| `docker ps` | `beanweb-pro-test-db-1` with `5432/tcp` and **no** host port |
| the desktop edition's two sites | unchanged |

**Never run `docker compose down -v`** in a Pro server directory: the
`pgdata` volume is every user's desktop.

### Backups

`deploy/backup/` holds a nightly dump of each Pro database: a script and a
systemd timer, installed by hand like the nginx files:

```bash
sudo install -m 755 deploy/backup/beanweb-pro-backup /usr/local/sbin/
sudo install -m 644 deploy/backup/beanweb-pro-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now beanweb-pro-backup.timer
sudo systemctl start beanweb-pro-backup.service   # one now, to see it work
```

- **Where they go:** `/var/backups/beanweb-pro/<project>/<date>.sql.gz`,
  readable by root only.
- **How long they're kept:** 14 days. A project with no running database is
  skipped, so prod is already listed.
- **What they don't cover:** they sit on the same disk as the database. That
  protects against mistakes, not against losing the machine; copy them
  off-box for that.

To restore -- this replaces everything in that database with the dump:

```bash
cd /var/www/beanweb-proserver-test
docker compose -p beanweb-pro-test stop proserver
docker compose -p beanweb-pro-test exec -T db psql -U beanweb -d beanweb \
  -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
sudo zcat /var/backups/beanweb-pro/beanweb-pro-test/<date>.sql.gz \
  | docker compose -p beanweb-pro-test exec -T db psql -U beanweb -d beanweb
docker compose -p beanweb-pro-test start proserver
```

The dump also holds every Pro app's schema (`app_crm` and the rest). Drop
those as well before restoring, or the restore stops at the first one that
already exists. App roles are cluster-wide and are not in the dump. Restoring
into the same database cluster finds them already there. Restoring into a new
cluster: start the deployer first, so it creates them.

### BeanContainer (the `shells` profile)

A Linux shell for the users a policy allows one
([docs/pro.md](../docs/pro.md#beancontainer),
[proshell/README.md](../proshell/README.md)). **Off** until it is turned on per
environment, and nothing on the host changes when it is: nginx's `proxy.conf`
already passes WebSockets.

It adds two containers to the environment's compose project: `shellsd`, a Docker
daemon for users' containers, and `proshell`, the broker that drives it. They
are apart from Pro apps' `appsd`, which can reach the database.

**The caveat, plainly.** `shellsd` is privileged, like `appsd`, but runs what
users type rather than images someone approved. On a host shared with other
sites, that is the decision to make before turning it on. What stands in the
way of an escape is gVisor, which gives each container a kernel of its own, and
no container is given a mount, a device or an administrative capability.

It needs the kernel's `xfs` module, which is loaded when `shellsd` starts. It
runs on sysweb1, where `kernel.apparmor_restrict_unprivileged_userns=1` stops
rootless appsd. The broker runs a container the way users' are run before it
calls itself ready, so a host where that does not work fails the deploy rather
than the users.

Turning it on: set the variable `PRO_SHELLS_ENABLED=true` on that **GitHub
environment** and run its Pro server deploy. The workflow adds `shells` to
`COMPOSE_PROFILES`, sets `BEANCONTAINER=on`, generates `CONTAINER_SECRET` once,
and fails unless the broker comes up ready. Check first that the host has the
memory (`SHELLSD_MEMORY`, 5 GB) and disk (`SHELLS_DISK`, 50 GB) to spare, and
set lower ones in `.env` if not. Then give a group the `beancontainer` role.

Names this adds on sysweb1: the containers `beanweb-pro-test-shellsd-1` and
`beanweb-pro-test-proshell-1`, and the volumes `beanweb-pro-test_shellsd-disk`,
`_shellsd-certs` and `_proshell-state`. Nothing on the host's ports. **`shellsd-disk` is not
rebuildable and not backed up**: it is everything users have in there.
`proshell-state` is how long each user keeps their container running; without it
they are all back on the default.

**Turning it off:** `docker compose -p beanweb-pro-test stop shellsd proshell`,
then in `.env` set `BEANCONTAINER=off` and take `shells` out of
`COMPOSE_PROFILES`, and unset the variable. The files stay in the volume.

**Leaving it out of the build:** set the variable `WITH_BEANCONTAINER=false` on
the GitHub environment. The web and the server deploys then both build without
it ([docs/pro.md](../docs/pro.md#beancontainer)), and the server deploy refuses
to run with `PRO_SHELLS_ENABLED=true` beside it. Turn it off as above first, if
it was on.

### Pro apps (the `apps` profile)

Admins deploy the service half of a Pro app from Coffee Shop
([docs/pro-apps.md](../docs/pro-apps.md)). This is **off** until it is turned
on per environment. Without it, the compose file runs exactly `db` and
`proserver`.

**Why Docker-in-Docker, and not the host's socket.** sysweb1 is shared.
Mounting `/var/run/docker.sock` into anything would hand it every other
site's containers: list, stop, exec, prune. Instead, the profile adds two
containers to the environment's own compose project:

- **`appsd`** is a `docker:dind` daemon. Every app image, container and
  network lives in its `appsd-data` volume. On the host, `docker ps` shows
  one `beanweb-pro-test-appsd-1` and no app containers. A prune inside it
  cannot reach anything else, and its `mem_limit`/`cpus` cap all apps
  together. It publishes nothing on the host.
- **`deployer`** (`prodeployer/`) has no listener and no ports, and is not
  privileged. It speaks TLS to appsd over an `internal` network that only the
  two of them join, using the client half of the certificate appsd generates.
  It reaches the database as its owner, to create each app's role and schema.

**The caveat, plainly: appsd is privileged and runs as root.** The dind
images need privilege, and the default is the rootful `docker:dind`, so a
container escape from appsd is root on the host. What DinD buys is scope and hygiene, not a hard boundary.
In practice, appsd only ever runs digest-pinned images from
`APP_IMAGE_PREFIXES`, created from a fixed locked-down template. In order of
strength, the ways to harden it:

1. **Rootless** (`APPSD_IMAGE=docker:dind-rootless`,
   `APPSD_DATA_PATH=/home/rootless/.local/share/docker`). An escape lands as
   an unprivileged uid. It needs cgroup v2 (`stat -fc %T /sys/fs/cgroup`
   prints `cgroup2fs`) **and** a host that allows unprivileged user
   namespaces. Ubuntu 23.10 and later do not by default
   (`kernel.apparmor_restrict_unprivileged_userns=1`): appsd crash-loops with
   `[rootlesskit:parent] error: failed to start the child: fork/exec
   /proc/self/exe: operation not permitted`, and the kernel log shows
   `apparmor="DENIED" profile="unprivileged_userns"`. Relaxing that is a
   host change, which is why sysweb1 runs rootful. Rootless also **cannot
   enforce per-app limits** (no cgroup delegation without systemd), only
   appsd's own.
2. **Sysbox** (`runtime: sysbox-runc` on appsd, after installing it on the
   host by hand) runs DinD with no privileged flag at all.

Turning it on, per environment, the usual way: set the variable
`PRO_APPS_ENABLED=true` on that **GitHub environment** (`test` or
`production`, *Settings -> Environments*) and run its Pro server deploy. The
workflow then writes `COMPOSE_PROFILES`, `APP_DEPLOY`, `CATALOGUE_DIR`,
`PKG_HOST_DIR` and `APP_IMAGE_PREFIXES` into the server's `.env` on every run
(the last two from the workflow's `pkg_host_dir` / `app_image_prefixes`
inputs), generates `DEPLOYER_SECRET` on the server once and never replaces it,
and fails the run unless the deployer comes up listening. Every other line in
`.env` is left alone. Unsetting the variable stops the workflow touching
those keys; it does **not** turn apps off (below). Registry access (step 2)
stays by hand.

By hand instead, or to see what the workflow does:

1. In the environment's `.env`, add:
   - `COMPOSE_PROFILES=apps`. That is what makes every later deploy keep
     appsd and the deployer up.
   - `APP_DEPLOY=on` and `CATALOGUE_DIR=/catalogue`.
   - `PKG_HOST_DIR=` the folder that environment's Coffee Shop scans (test:
     `/var/www/beanweb-pkgs`).
   - `APP_IMAGE_PREFIXES=ghcr.io/hali-coding/beanweb-app-`.
   - `DEPLOYER_SECRET=$(openssl rand -base64 48)`.
2. **Registry access.** `proapps.yml` pushes `ghcr.io/hali-coding/beanweb-app-*`.
   GHCR packages start private. Either make each one public (*Package
   settings -> Change visibility*), or give the deployer
   `REGISTRY_AUTH=$(printf '{"username":"…","password":"<read:packages token>","serveraddress":"ghcr.io"}' | base64 -w0)`.
3. Deploy the server as usual (`deploy-proserver-test.yml`). It ships
   `prodeployer/` beside `proserver/`.
4. Check:
   - `docker compose -p beanweb-pro-test ps` lists `appsd` and `deployer`;
   - `docker compose -p beanweb-pro-test logs deployer` ends with
     `listening for app_backends`;
   - deploying the Mini CRM from Coffee Shop's *Service* menu turns it
     *Running* within a minute or so.

Names this adds on sysweb1: the containers `beanweb-pro-test-appsd-1` and
`beanweb-pro-test-deployer-1`, and the volumes `beanweb-pro-test_appsd-data`,
`_appsd-certs` and `_appsd-backups`. Nothing on the host's ports.

**Snapshots.** Before every migration, the deployer dumps that app's schema
to `appsd-backups`, as `<slug>/<time>-<version>.dump`, keeping the last five.
To put one back after a release broke the expand/contract rule:

```bash
docker compose -p beanweb-pro-test exec deployer ls /backups/crm
docker compose -p beanweb-pro-test exec -T deployer sh -c \
  'pg_restore --clean --if-exists -d "$DATABASE_URL" /backups/crm/<file>.dump'
```

It runs as the database owner and keeps the owners recorded in the dump, so
the schema and its tables go back to `app_crm`. Stop the service first (*Stop
Service…*) and redeploy the version the snapshot was taken under (the file
name says which); a newer image would only migrate it forward again.

**Turning it off:** `docker compose -p beanweb-pro-test stop appsd deployer`,
and remove `COMPOSE_PROFILES` from `.env`. The gateway answers 503 and every
app's data stays in the database. Removing an app's data for good is by hand:
`DROP SCHEMA app_<slug> CASCADE; DROP ROLE app_<slug>;`. Never `down -v`:
`appsd-backups` and `pgdata` are not rebuildable, although `appsd-data` is.

