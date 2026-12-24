# BeanWeb

A BeOS R5 desktop that runs in a browser tab: yellow partial-width window
tabs, grey beveled widgets, and the Deskbar in the top-right corner. The
window manager, the filesystem, the shell and every application run in the
page. There is no account, no server to install and nothing to sign in to.
Open the tab and the desktop is there, and your files are still there the
next time you open it.

Built with React 19, TypeScript, Vite and Zustand. About 160 KB of gzipped
JavaScript. The Anthropic SDK is only fetched the first time the Claude app
talks to the API.

![Tracker browsing /boot/home beside a game of Tetris, with the Deskbar top-right](docs/screenshot1.png)

![StyledEdit over an unsaved beanweb.txt, the Terminal listing ~/documents, and the About BeanWeb window](docs/screenshot2.png)

BeanWeb comes in two editions built from the same source:

- **BeanWeb**, the desktop edition and the default build. It is one person's
  desktop, kept in one browser, and most of this README is about it.
- **BeanWeb Pro** is the same desktop for a small company. People sign in,
  users and groups live on a central server, each person's desktop follows
  them from one browser to the next, and policies decide which apps
  they see. See [BeanWeb Pro](#beanweb-pro) below, and
  [docs/pro.md](docs/pro.md) for running it in an office.

## Quick start

```bash
npm ci           # clean install
npm run dev      # http://localhost:5173
npm test         # vitest + jsdom
npm run build    # static site in dist/; host it anywhere
```

`dist/` is plain static files. Any web server can serve it, and it works
from a laptop as well as from a public host.

| Command | |
|---|---|
| `npm run dev` | Vite dev server with hot reload |
| `npm run build` | Type-check, then build the desktop edition into `dist/` |
| `npm run preview` | Serve the production build |
| `npm test` / `npm run test:watch` | The Vitest suite, once or in watch mode |
| `npm run typecheck` | Types only |
| `npm run build:pkgs` | Pack every package in `pkgs/` into an installable `.pkg` |
| `npm run pro up` / `npm run pro down` | All of the Pro edition on your machine, with test accounts; `down` deletes it (needs Docker) |
| `npm run dev:pro` / `npm run build:pro` | The Pro edition's client alone (needs `proserver/`; see below) |

### Run it with Docker

Every release is published as a public image, for amd64 and arm64 (releases up
to v0.1.1 were published for amd64 only):

```bash
docker run --rm -p 8080:8080 halicode/beanweb
```

Then open http://localhost:8080. The image holds the desktop edition and
its own Coffee Shop, stocked with that release's packages, so the store's
*Browse* pane works with nothing else running. Your files and settings live
in the browser, not in the container, so you can stop, upgrade or remove the
container without losing them. The Claude app only remembers your API key
across reloads on `http://localhost`, which the browser treats as a secure
context. Open the page by a LAN address over plain http and the key lasts
only that session.

BeanWeb Pro has an image of its own, with the Pro server and its database
inside it:

```bash
docker run -d -p 127.0.0.1:8080:8080 -v beanweb-pro:/data halicode/beanweb-pro
```

Sign in as `admin` / `beanweb-admin` or `guest` / `beanweb-guest`. These
passwords are public, so change them before anyone else can reach the port.
[Its Docker Hub page](https://hub.docker.com/r/halicode/beanweb-pro) covers
choosing your own passwords, accounts and `PUBLIC_ORIGIN`.

To build either image yourself: `docker build -f docker/Dockerfile -t beanweb .`,
with `--build-arg EDITION=pro` for Pro.

## What's in it

### The desktop

- **Window manager.** Drag a window by its yellow tab. Resize it from the
  hatched corner or any edge. Double-click the tab to zoom. Shift-drag slides
  the tab along the window's top edge, the way R5 did it.
- **Deskbar.** The Be menu, a live clock and one entry per open window. The
  Be menu lists the applications, then the games, then anything you have
  installed. It ends with *Restart* and *Shut Down*. Like R5, they ask any
  window holding unsaved work before they quit it.
- **Right-click menus** on the desktop (which opens the Be menu, as R5 did),
  desktop icons, Tracker items and empty folder space, window tabs and
  Deskbar entries. Text fields keep the browser's own menu, because that is
  the one that can paste.
- **Pin to Desktop** puts any app beside the built-in icons (beanweb, home,
  Terminal, Coffee Shop and Trash). **Launch at Startup** chooses the apps
  that open whenever the desktop boots. Both are on an app's right-click menu
  in Tracker and in the Deskbar, and *Launch at Startup* is also in
  Preferences.
- **Dark mode**, from Preferences. The palette is derived the way R5 derived
  its greys, from one panel colour.
- **Phones and tablets.** Below 768px wide, windows go full-screen and the
  Deskbar becomes a dock along the bottom.

### Applications

| App | |
|---|---|
| **Tracker** | The file manager over the virtual disk, with icon and list views. Double-clicking a document opens it in the app that claims its type: `.svg` in Draw, `.bas` in BASIC, anything else in StyledEdit. |
| **Terminal** | A shell over the same disk: `ls cd pwd cat tree mkdir touch rm echo`, `edit` / `basic` / `draw` / `open` to open a file in an app, `import` / `export` to move files to and from your computer, and `apps date uname whoami fortune clear help`. Arrow up and down for history. |
| **StyledEdit** | A text editor. It has a font menu, a file panel for Open and Save As, a `*` in the title while there are unsaved changes, and a prompt before closing unsaved work. |
| **Draw** | Vector illustration in the shape of CorelDRAW. A toolbox holds rectangle, ellipse, line, curve, freehand and text tools, plus a node tool that bends and edits curves. A property panel sets fill, linear and radial gradients, outline and corner radius. Line and curve ends snap to points already on the page. Undo goes 50 steps back. Documents are real `.svg` files in `~/drawings`, and anything Draw cannot model is kept and written back unchanged rather than dropped. |
| **BASIC** | A QBasic-style interpreter. The editor holds the listing, and a second window is the program's screen. It covers SCREEN 0, 1, 2, 7–9 and 11–13 with PSET, LINE, CIRCLE, PAINT, DRAW, PALETTE, VIEW, WINDOW, GET/PUT, INPUT and INKEY$. F5 runs and Esc breaks. Example programs are in `~/basic`. |
| **Pulse** | R5's CPU monitor: one LED bar per core. The core count is real. The load is a simulation that rises when the page is busy, and the app says so itself. |
| **Preferences** | Light or dark, a 12- or 24-hour clock, which apps launch at startup, and *Factory Reset…*. |
| **Coffee Shop** | The app store. See [Coffee Shop and packages](#coffee-shop-and-packages). |
| **Claude** | A small chat client for the Anthropic API. Needs your own key; see [the Claude app and your API key](#the-claude-app-and-your-api-key). |

**Games:** **Tetris** has the 7-bag randomiser, wall kicks, a landing shadow
you can switch off and a touch pad on phones. **Bean Challenge** is a tile
puzzle in the spirit of *Chip's Challenge* with thirty levels: collect the
beans, open the socket and reach the exit before the clock runs out.

### Your files

Everything you create or edit is saved in this browser and is still there
after a reload. *Import…* and *Export…* (in Tracker's menus, or `import` and
`export` in Terminal) copy files between the virtual disk and your computer.

*Factory Reset…*, in Preferences and in About BeanWeb, puts the desktop back
the way it shipped. It wipes the disk, every setting (your API key included),
every installed package and your Bean Challenge progress. It asks first.
Before it wipes anything it quits every window, the same way Restart does.

## Coffee Shop and packages

![Coffee Shop's Browse tab showing IconEdit and Mushroom Command, beside the About Packages window explaining the sandbox](docs/screenshot_coffeeshop.png)

You can install applications. A **package** is a `.pkg` file: a zip holding
a manifest, an entry script and an icon. Coffee Shop has two tabs.
*Browse* is a catalogue of packages, served by the small optional backend in
[`coffeeshop/`](coffeeshop/). *Installed* is what is already on this desktop,
and what each app is allowed to touch. *File → Install from This computer…*
installs a `.pkg` you have on disk, so the catalogue is not required.

Every package runs in a sandboxed iframe on an opaque origin. It cannot read
the desktop's storage, your files outside its own folder or your API key.
Its Content-Security-Policy gives it no network access, so nothing it can see
can be sent anywhere. *Help → About Packages* explains this to whoever is
about to install one.

To write one:

```bash
node pkgs/build.mjs init bean-paint --name "Bean Paint" --ext .bpaint
node pkgs/build.mjs bean-paint      # -> pkgs/dist/<id>.pkg
```

`init` writes a package that already builds, installs and runs, so you start
from something that works and change it. [docs/packages.md](docs/packages.md)
covers the format, the `bw` API a package runs against and the permissions a
user is asked to grant. [pkgs/](pkgs/) has working source. IconEdit is a
pixel editor in plain ES2020 with no build step. Bean Sweeper and Mushroom
Command are games.

## The Claude app and your API key

![The Claude app answering a question about BeOS, running on claude-haiku-4-5 with token usage in the status bar, Tracker open on /boot/home behind it](docs/screenshot_claude.png)

Claude is a small chat client. Replies stream in and can be stopped partway,
and each conversation keeps its history. Its **Model** menu lists the models
your key can actually reach, cheapest first, and it starts on the cheapest.

There is no server here to hold a key, so the app calls the Anthropic API
straight from the browser with a key you enter yourself. The key is
encrypted before it is stored: it is sealed with AES-GCM under a
non-extractable browser key, and only the ciphertext reaches
`localStorage`. That protects it from a profile dump, a synced backup or the
next person at the machine. It does **not** protect it from a script running
on the page, which can decrypt it exactly as the app does. That is fine for
a desktop you run yourself, and it is why a public deployment of BeanWeb
should not invite people to paste a key.

Use a key you are willing to rotate. No key ships with this repository, and
none is ever written to the virtual disk. The Pro edition does not offer the
Claude app at all.

## Keyboard

R5 used Alt where most systems use Ctrl, so BeanWeb does too, and Ctrl is
left to the browser.

| Key | Action |
| --- | --- |
| `Alt+W` | Close the active window |
| `Alt+Tab` / `Alt+Shift+Tab` | Cycle windows |
| `Alt+S` / `Alt+O` | Save / open (StyledEdit, BASIC, Draw) |
| `Alt+N` | New drawing (Draw) |
| `Alt+Z` / `Alt+Shift+Z` | Undo / redo (Draw) |
| `Alt+D` / `Alt+Q` | Duplicate / convert to curves (Draw) |
| `F5` / `Esc` | Run / break (BASIC) |
| `Esc` | Dismiss a menu or alert |
| `←` `→` `↓` | Move / soft drop (Tetris) |
| `↑` `X` / `Z` | Rotate / rotate back (Tetris) |
| `Space` / `P` | Hard drop / pause (Tetris) |
| Arrows, `R`, `P` | Move, restart the level, pause (Bean Challenge) |

## Browsers

BeanWeb works on phones, tablets and desktops. Everything uses Pointer
Events, so touch and mouse behave the same.

The R5 scrollbars (beveled trough, stippled knob, arrow ends) need
`::-webkit-scrollbar`, so they render fully in Chrome, Edge and Safari.
Firefox falls back to `scrollbar-color`, which has the right colours but is
plainer.

## BeanWeb Pro

`npm run build:pro` builds the same desktop for a small company, with
a small server behind it ([`proserver/`](proserver/): Node and
Postgres). The apps, the look and the files are unchanged. What changes is
whose desktop it is:

- **People sign in.** Through the company's identity provider (Okta, Entra
  ID, Google Workspace, Keycloak or anything else that speaks OpenID
  Connect), with names and passwords kept on the server, or as a guest at a
  shared kiosk screen. The login screen asks for a name first and works out
  which of those applies.
- **The desktop roams.** Each person's files, settings and installed
  packages are stored on the server, so they get the same desktop on any
  machine they sign in from. *Log Out* saves everything before it ends the
  session. If two tabs edit the same desktop, the second one is told to
  reload instead of silently overwriting the first.
- **Groups decide what people see.** Groups come from the identity provider
  or are managed on the server. A policy has a name, is given to groups, and says which
  apps their members get, and whether they may install packages, factory-reset or shut down.
  It can also set the apps that open when they sign in. Everyone starts
  with a policy that allows it all, and any other can take away or give.
- **Internal apps ship as packages.** Put a company's own `.pkg` files in
  the Coffee Shop catalogue, and staff install them from *Browse* like
  anything else.

The client only hides what a policy leaves out. The server is what enforces
it: each person reaches only their own data, installs are refused where they
are not allowed, and every admin route checks for the role it needs.

[docs/pro.md](docs/pro.md) walks through setting Pro up for an office: a
worked example, the choices to make and what is not built yet.
[proserver/README.md](proserver/README.md) is the server's full reference
(configuration, sign-in modules, policy rules, API), and
[deploy/README.md](deploy/README.md) is how the hosted instances are deployed.

## Repository layout

| Path | |
|---|---|
| `src/` | The app. `src/pro/` is the Pro edition's entry and is never imported by the desktop build. |
| `tests/` | Vitest + jsdom suite |
| `pkgs/` | Package sources, built into `.pkg` files. Independent of `src/`. |
| `coffeeshop/` | The optional catalogue server behind Coffee Shop's *Browse* tab |
| `proserver/` | The Pro edition's server: sign-in, users, groups, roaming desktops |
| `proshell/` | BeanContainer: a Linux container per Pro user |
| `deploy/` | nginx sites, backups and the by-hand half of deployment |
| `docs/` | The package format, the Pro guide and screenshots |

Architecture, design-system rules and contributor conventions are in
[CLAUDE.md](CLAUDE.md).

## Notes

All artwork is original SVG. This is an affectionate homage and is not
affiliated with Be Incorporated or the Haiku project.

## Maintainers: bean-bot

`bean-bot` is a PR comment workflow that helps keep docs up to date in PRs.

When a PR is opened or reopened, bean-bot posts an introduction comment with
the command quick start.

- Trigger a preview with a PR comment: `@bean-bot update docs`.
- Optional intent is supported: `@bean-bot update docs mention changes to BASIC screen behavior`.
- Apply a preview with: `@bean-bot apply <token>`.
- Only collaborators with write access can run commands.
- Current write scope is limited to `README.md` and `docs/`.
- Fork PRs get fallback guidance instead of a commit; the token cannot write to
  a fork branch.

The workflow lives in `.github/workflows/bean-bot.yml` and the runtime script
is `.github/scripts/bean-bot.mjs`.

The job is privileged: `issue_comment` runs with the base repository's token
and `contents: write`, so it **never checks out the PR head**. Only the base
ref is on disk, and the docs file is read and written through the GitHub
Contents API on the head branch. Keep it that way: a checkout of the head would
put attacker-controlled code beside a write-scoped token.
