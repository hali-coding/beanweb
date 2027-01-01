# BeanWeb Pro

**The BeOS R5 desktop in your browser tab, for a team.** People sign in, and
each person's files, settings and installed apps are kept on the server and
follow them to any browser. Groups decide which apps people see. This image
runs all of it in **one container**: the Pro server, its PostgreSQL
database, the web desktop and the Coffee Shop app store.

Want the single-user desktop with no sign-in? That is
[halicode/beanweb](https://hub.docker.com/r/halicode/beanweb).

![StyledEdit, the Terminal and the About BeanWeb window on the desktop](https://media.githubusercontent.com/media/hali-coding/beanweb/main/docs/screenshot2.png)

## Quick start

```bash
docker run -d --name beanweb-pro -p 127.0.0.1:8080:8080 -v beanweb-pro:/data halicode/beanweb-pro
```

Then open **http://localhost:8080** and sign in with one of the default
accounts:

| Name | Password | |
|---|---|---|
| `admin` | `beanweb-admin` | Administrator |
| `guest` | `beanweb-guest` | An ordinary user |

> **These passwords are published right here.** Change them before anyone
> else can reach the port. The command above binds to `127.0.0.1` for
> exactly this reason.

- **`-v beanweb-pro:/data`** keeps every account, desktop and installed
  app. Without it, they go when the container is removed.
- The first start takes a few seconds longer while it creates the database
  and the two accounts.

## Choosing your own passwords

Set them on the **first** start, while `/data` is still empty:

```bash
docker run -d --name beanweb-pro -p 127.0.0.1:8080:8080 -v beanweb-pro:/data \
  -e BEANWEB_ADMIN_PASSWORD='something-long' \
  -e BEANWEB_GUEST_PASSWORD='something-else' \
  halicode/beanweb-pro
```

Passwords need at least 10 characters. After the first start these variables
are ignored, so an account you have changed or removed stays that way. Change
a password later with:

```bash
docker exec -it beanweb-pro beanweb-accounts passwd admin
```

## Another port or hostname

The server refuses sign-ins and saves from any address but the one it was
told users open. If you map another port or open it by another name, say so
with `PUBLIC_ORIGIN`:

```bash
docker run -d -p 3000:8080 -e PUBLIC_ORIGIN=http://localhost:3000 -v beanweb-pro:/data halicode/beanweb-pro
```

**If signing in fails with "cross-origin request refused"**, `PUBLIC_ORIGIN`
does not match the address in your browser's address bar.

## Managing accounts

```bash
docker exec -it beanweb-pro beanweb-accounts list
docker exec -it beanweb-pro beanweb-accounts add ada --name "Ada Lovelace"
docker exec -it beanweb-pro beanweb-accounts add grace --role administrator
docker exec -it beanweb-pro beanweb-accounts remove ada
docker exec -it beanweb-pro beanweb-accounts rescue admin
```

`rescue` is the way back in when nobody is an Administrator any more: it enables
and unlocks the account, gives it the role and asks for a new password.

`add` asks for the new password. Run the command with no arguments to see
every option. Groups and the policies that decide what people may do are
covered in [docs/pro.md](https://github.com/hali-coding/beanweb/blob/main/docs/pro.md).

## Configuration

The image is configured with the same environment variables as the Pro
server's own deployment. A few that matter here:

| Variable | Default | |
|---|---|---|
| `PUBLIC_ORIGIN` | `http://localhost:8080` | The address users open |
| `BEANWEB_ADMIN_USER` / `_PASSWORD` | `admin` / `beanweb-admin` | The first admin, made on the first start only |
| `BEANWEB_GUEST_USER` / `_PASSWORD` | `guest` / `beanweb-guest` | The first ordinary user, made on the first start only |

What people may do is not set here but in the database. At first everyone
has every app and may do everything on their own desktop. To hold some of them to
less, make a policy in **Organization** and give it to a group.

To sign in through Okta, Entra ID, Google or Keycloak instead, see the
[Pro server's reference](https://github.com/hali-coding/beanweb/blob/main/proserver/README.md).

## Backup

Everything lives in `/data`, the key that encrypts S3 drives' keys
(`/data/drives-key`) too. Set `DRIVES_KEY` to keep that one elsewhere. To take a portable copy of the database:

```bash
docker exec beanweb-pro pg_dump -h 127.0.0.1 -U beanweb beanweb > beanweb-pro.sql
```

## Not in this image

- **Pro apps** (company apps with their own services, like the sample CRM).
  They need a Docker-in-Docker host, which is more than one unprivileged
  container should be. See [docs/pro-apps.md](https://github.com/hali-coding/beanweb/blob/main/docs/pro-apps.md).
- **The Claude app.** The Pro edition never offers it.

This image is for trying BeanWeb Pro and running it on a machine you trust.
For a real office, put HTTPS in front of it and read
[docs/pro.md](https://github.com/hali-coding/beanweb/blob/main/docs/pro.md).

## Tags and details

- **Tags:** `latest` is the newest stable release. `X.Y.Z` is one exact
  release, and `X.Y` is the newest patch of a minor release. Built for
  `linux/amd64` and `linux/arm64`; releases up to `0.1.1` were published for
  `linux/amd64` only.
- **Port:** `8080` (nginx), the only one published. PostgreSQL listens on
  the container's loopback only.
- **User:** every process runs as the unprivileged `node` user, under tini.
  If any of them stops, the container stops.
- **Health check:** built in. It probes the desktop, the catalogue and the
  Pro server.

## Source

BeanWeb is MIT-licensed, and all of its icons and artwork are original. It
is a tribute to BeOS, and is not affiliated with Be Inc. or Haiku.

- Source, issues and the full README: [github.com/hali-coding/beanweb](https://github.com/hali-coding/beanweb)
- Image build: [docker/Dockerfile](https://github.com/hali-coding/beanweb/blob/main/docker/Dockerfile)
