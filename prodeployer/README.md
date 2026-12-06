# BeanWeb Pro app deployer

This service runs the services of Pro apps
([docs/pro-apps.md](../docs/pro-apps.md)) after an admin deploys them from
Coffee Shop. It has its own `package.json` (just `pg`), Dockerfile and test
suite. Like `coffeeshop/` and `proserver/`, it could move to a repository of
its own unchanged.

It has **no listener**. Its only input is the `app_backends` table that
`proserver/` writes, read on `LISTEN app_backends` and on a 30-second pass.
Its only outputs are containers inside **appsd** and the status it writes
back. appsd is the Docker-in-Docker daemon beside it, reached over TLS. The
deployer never talks to the host's Docker.

| File | |
|---|---|
| `plan.mjs` | Pure rules: the fixed container template, the image allowlist and digest check, the derived database password, the environment an app is owed. |
| `reconcile.mjs` | The sequence: provision, pull, snapshot, `migrate` job, swap, health check, and put the old version back on failure. Then remove strays and prune images. Docker, the database, snapshots and the health probe are all injected. |
| `docker.mjs` | Only the Docker Engine API calls the reconciler uses, over `node:https`. No `exec`, no volumes, no binds. |
| `database.mjs` | `CREATE ROLE app_<slug>` / `CREATE SCHEMA … AUTHORIZATION`, idempotent, and the `pg_dump` snapshot. It never drops anything. |
| `store.mjs` | The two queries. It writes status only for the generation it acted on. |
| `main.mjs` | Configuration, the LISTEN loop, one pass at a time. |

## Configuration

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | The Pro database, as its **owner**, which it needs to create roles and schemas. App containers get their own role in a URL built from this. |
| `APP_DATABASE_HOST` | `DATABASE_URL`'s host | The database host written into app containers' `DATABASE_URL`. It must be a **dotted** name: apps run inside appsd, whose resolver does not forward single-label names like `db`. The compose file sets `db.apps.internal`, an alias of db on the `apps` network. |
| `DEPLOYER_SECRET` | required | At least 32 characters. Each app's database password is HMAC(secret, slug), so nothing stores one. Changing it rotates them all on the next pass that recreates a container. |
| `APP_IMAGE_PREFIXES` | required | Checked again here, whatever proserver allowed. |
| `DOCKER_HOST` / `DOCKER_CERT_PATH` | required | `tcp://appsd:2376` and the client certificate folder (`ca.pem`, `cert.pem`, `key.pem`). `unix://` works for development, but never point it at a shared host's socket. |
| `APPSD_HOST` | `DOCKER_HOST`'s host | Where published app ports are probed for health. |
| `REGISTRY_AUTH` | | base64 JSON for a private registry (`{"username","password","serveraddress"}`). |
| `APP_MEMORY` / `APP_CPUS` / `APP_PIDS` | `256m` / `0.5` / `128` | Per app. Enforced only by a rootful appsd. |
| `HEALTH_TIMEOUT_SECONDS` / `MIGRATE_TIMEOUT_SECONDS` / `RECONCILE_SECONDS` | `60` / `300` / `30` | |
| `BACKUP_DIR` | `/backups` | Pre-migration snapshots, the last five per app. |

## Tests

```bash
npm ci
TEST_DATABASE_URL=postgres://beanweb:…@localhost:5432/beanweb_test npm test
```

`reconcile.test.mjs` drives the whole sequence against a fake appsd. The
database tests check, against a real Postgres, that an app role cannot read
the Pro server's tables or another app's schema. Without `TEST_DATABASE_URL`
they are skipped. The snapshot test is also skipped when the local `pg_dump`
is older than the server.
