# BeanWeb

**A BeOS R5 desktop that runs in your browser tab.** Yellow window tabs,
grey bevelled widgets and the Deskbar in the top-right corner. The window
manager, the filesystem, the shell and every application run in the page.
This image serves the desktop and its app store from one container.
Want sign-in, users and groups for a team? That is
[halicode/beanweb-pro](https://hub.docker.com/r/halicode/beanweb-pro).

![Tracker browsing /boot/home beside a game of Tetris, with the Deskbar top-right](https://media.githubusercontent.com/media/hali-coding/beanweb/main/docs/screenshot1.png)

## Quick start

```bash
docker run --rm -p 8080:8080 halicode/beanweb
```

Then open **http://localhost:8080**.

You can also keep it running in the background:

```bash
docker run -d --name beanweb --restart unless-stopped -p 8080:8080 halicode/beanweb
```

## What's inside

| | |
|---|---|
| **Tracker** | A file manager over the virtual disk, with icon and list views |
| **Terminal** | A shell: `ls`, `cd`, `cat`, `tree`, `edit`, `open`, `import` / `export` and more |
| **StyledEdit** | A text editor with a file panel and an unsaved-changes prompt |
| **Draw** | Vector illustration in the shape of CorelDRAW, saving real `.svg` files |
| **BASIC** | A QBasic-style interpreter with graphics: SCREEN, LINE, CIRCLE, PAINT, DRAW and more |
| **Pulse** | R5's CPU monitor, one LED bar per core |
| **Coffee Shop** | The app store, stocked with this release's packages |
| **Games** | Tetris, and Bean Challenge, a thirty-level tile puzzle |
| **Claude** | A small chat client for the Anthropic API, using your own key |

Also included: dark mode, right-click menus, desktop pins, startup apps, and
a layout that goes full-screen on phones and tablets.

## The app store works offline

![Coffee Shop's Browse tab beside the About Packages window explaining the sandbox](https://media.githubusercontent.com/media/hali-coding/beanweb/main/docs/screenshot_coffeeshop.png)

The container runs its own Coffee Shop catalogue, so *Browse* lists that
release's packages straight away: **Bean Sweeper**, **IconEdit** and
**Mushroom Command**. Every package runs in a sandboxed iframe with no
network access. *File → Install from This computer…* installs any `.pkg`
you have yourself.

## Your data stays in your browser

Files, settings and installed apps are saved in the browser you opened
BeanWeb in, not in the container. Stopping, upgrading or deleting the
container loses nothing, and nothing needs a volume. To start fresh, use
*Factory Reset…* in Preferences.

The **Claude** app keeps your API key encrypted in the browser. It is only
remembered across reloads when the page is opened on `http://localhost`,
which browsers treat as a secure context. Over plain http on a LAN address,
the key lasts only that session.

## Tags

| Tag | |
|---|---|
| `latest` | The newest stable release |
| `X.Y.Z` | One exact release, e.g. `0.1.0` |
| `X.Y` | The newest patch of a minor release |

Images are built for `linux/amd64` and `linux/arm64`. Releases up to `0.1.1`
were published for `linux/amd64` only.

## Details

- **Port:** `8080` (nginx). Map it anywhere: `-p 3000:8080`.
- **User:** runs as the unprivileged `node` user, under tini.
- **Health check:** built in. It probes the desktop and the catalogue.
- **Behind a reverse proxy:** pass everything through, `/api/coffeeshop`
  included. It is a plain static site plus one read-only JSON API.

## Source

BeanWeb is MIT-licensed, and all of its icons and artwork are original. It
is a tribute to BeOS, and is not affiliated with Be Inc. or Haiku.

- Source, issues and the full README: [github.com/hali-coding/beanweb](https://github.com/hali-coding/beanweb)
- Writing a package: [docs/packages.md](https://github.com/hali-coding/beanweb/blob/main/docs/packages.md)
- Image build: [docker/Dockerfile](https://github.com/hali-coding/beanweb/blob/main/docker/Dockerfile)
