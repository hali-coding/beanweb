# BeanContainer's broker

BeanContainer gives a BeanWeb Pro user a Linux shell of their own: Ubuntu
26.04, `sudo`, `ssh` and the usual tools, and whatever they install, kept until they reset it, plus storage that a
reset leaves alone. This folder
is everything on the server's side but the gate, which is
`proserver/containers.mjs`.

```text
browser (xterm.js) ── WebSocket ──▶ proserver ── signed ──▶ proshell ── TLS ──▶ shellsd ──▶ bean-<user>
                    session, policy, Origin       this folder            a Docker daemon      gVisor
```

| | |
|---|---|
| `*.mjs` | The broker. The only thing that can drive `shellsd`, with no published port. |
| `daemon/` | `shellsd`: Docker-in-Docker with gVisor, a disk of a fixed size and a firewall. |
| `image/` | What a user gets. The broker builds it inside `shellsd` when it starts. |

## What holds

- **The container is a fixed template** (`plan.mjs`). A request says whose it is
  and what they are called, and nothing else. Root in it is root on gVisor's kernel, not on the host's.
- **It reaches the public internet and nothing nearer** (`daemon/start.sh`): not
  the database, the server, the daemon, another user or a private address. Add
  networks to refuse with `SHELLS_BLOCK`. Its traffic leaves from the server's
  own address, so what users do out there is done in the server's name.
- **All of it is in one file of a fixed size**, so it cannot fill the host's
  disk, and each container has its own limit inside that.
- **A user is a hash** of their database id and their identity together, so a
  restored database that hands an old id to someone new does not hand over the
  files too.

## What does not

- `shellsd` is privileged, as every Docker-in-Docker is. Someone who broke out
  of gVisor *and* the container would be root on the host.
- `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` are kept by Docker outside
  a container's disk limit. Someone who filled the disk through them would stop
  the other users' containers from writing. The host is not affected.
- The files are **not in the nightly backup**, which is of the database.

## How long things last

Files last until *Container → Reset…*, except those in `~/storage`, which is a
volume of its own and lasts until a factory reset or the user being deleted.

Running programs last until the container is stopped: by *Stop…* or *Restart…*, when no
window has been open on it for as long as its user chose in *Container → Preferences…*, which
may be for ever, or when `shellsd` restarts, which a deploy does only if `daemon/`
changed. Never to make room: a full server refuses whoever comes next, so one where
people choose *Until I stop it* needs room to match.

An Administrator sees what is running in *Organization → Containers*, stops one there, and
sets the memory and the number at once without touching `.env`. Those two are in the
Pro database (`container_limits`) and come here in the signed header of every window
that opens, so this service keeps no copy and needs no database. A lower number stops
nobody. Memory is changed on a container's next start, never under a running one.
`SHELLSD_MEMORY` stays in `.env`: it is the ceiling those two are checked against.

Each tab is a tmux session of its own in the one container: `main`, or `tab-` and eight hex
digits, which the browser picks. The list of them is asked of tmux, so any browser finds the
same tabs, and nothing is kept here. `image/bean-attach` opens one. The broker sends that
file along with every tab instead of running the image's copy, so a change to it reaches
containers made before it. What runs in a tab is read from `/proc`: under gVisor tmux's
`pane_current_command` is always `env`. A user has 16 tabs open at most, all windows together.

What each user chose is in the `proshell-state` volume (`keeps.mjs`). Losing it puts
everyone back on `CONTAINER_IDLE_MINUTES`.

A change to `image/` makes a new image. Containers already made keep the old one
until they are reset, as a new one would take what was installed.

## The account

It is named after the BeanWeb user (`linuxName` in `plan.mjs`):
`Ada.Lovelace@example.com` is `ada.lovelace`. A name Ubuntu already uses gets
`-user` after it, and one with no Latin letters is `bean`. `image/bean-init`
makes the account on the container's first start, so someone whose BeanWeb name
changes gets the new one when they reset. The id is always 1000, so
their storage stays theirs.

## Configuration

Set in `proserver/.env`; the compose file passes them on.

| Variable | Default | |
|---|---|---|
| `CONTAINER_SECRET` | required | At least 32 characters, the same for proserver. Signs requests between the two. |
| `CONTAINER_MEMORY` / `CONTAINER_CPUS` / `CONTAINER_DISK` | `1g` / `1` / `5g` | Per user. New memory reaches a container on its next start, CPU and disk when it is reset. The memory holds unless an Administrator has set another. |
| `CONTAINER_STORAGE` | `5g` | `~/storage`, per user, on top of `CONTAINER_DISK`. Set when a user's storage is first made; changing it later reaches new users only. |
| `CONTAINER_PIDS` | `512` | Processes and threads per user. Not passed on by the compose file. |
| `CONTAINER_IDLE_MINUTES` | `120` | With no window open, before a container is stopped, for users who have not chosen a time themselves. |
| `CONTAINER_MAX_RUNNING` | `4` | At once, with a window open or not. One more is refused. Holds unless an Administrator has set another. |
| `SHELLS_DISK` | `50g` | Everyone's together. It takes that much of the host's disk only as it fills. Can be raised, not lowered. |
| `SHELLSD_MEMORY` / `SHELLSD_CPUS` | `5g` / `2` | Everyone's together. Keep the first above `CONTAINER_MAX_RUNNING` × `CONTAINER_MEMORY`. |
| `SHELLS_BLOCK` | | More networks to refuse, `203.0.113.0/24 …`. |

## Tests

`npm test` needs no Docker. What it cannot see -- gVisor, the disk, the
firewall, tmux -- wants a real daemon:

```bash
cd proserver    # with BEANCONTAINER=on and CONTAINER_SECRET in .env
docker compose --profile shells up -d --build
```
