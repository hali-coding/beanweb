# pkgs/

Application packages for BeanWeb. Each directory here is one package, built
into a `.pkg` you can install from Coffee Shop.

These are **not** part of the app. Nothing in `src/` imports them and nothing
here imports `src/`; `pkgs/build.mjs` is a standalone node script, so a package
could move to its own repository unchanged. That independence is the point —
it is the check that the format really is a format.

```bash
npm run build:pkgs            # every directory here
node pkgs/build.mjs iconedit  # just one
```

Output lands in `pkgs/dist/<id>.pkg` (gitignored). Install it with Coffee
Shop's *File → Install from This computer…*.

`docs/packages.md` is the format and the `bw` API.

## Starting one

```bash
node pkgs/build.mjs init beanpaint
node pkgs/build.mjs init bean-paint --name "Bean Paint" --ext .bpaint
```

That writes `pkgs/<dir>/` with a manifest, an entry script and an icon, and
what it writes **already builds and runs** — install it and it is a small text
editor with the desktop's own menus, file panels and dark mode. It is a working package
to change rather than a stub with holes in it, which is the only version of a
scaffold that stays honest: it is built by `tests/pkgs.test.ts` and read back
through Coffee Shop's own reader, so a change to the format that breaks the
starting point fails in CI.

| | |
|---|---|
| `--id` | the install key; defaults to `com.example.<dir>` |
| `--name` | the application name; defaults to the directory, title cased |
| `--publisher`, `--summary` | shown by Coffee Shop |
| `--description` | the longer pitch, shown only in Coffee Shop's detail pane |
| `--ext .bpaint` | a file type this app opens, repeatable |
| `--into <dir>` | write it somewhere other than `pkgs/` |

The manifest it writes asks for the `documents` permission, because the starting
app opens and saves files, of the types in `documents`: the ones given with
`--ext`, or `.txt`. Delete both fields if yours has none — a package is asked
about at install time and it should not ask for what it does not use. Add `fs`
for things of its own it keeps between runs, like settings. `docs/packages.md`
has the list and what each entry grants.

### Looking like part of the desktop

Every package here is `"format": 2`: the page starts with the desktop's own
stylesheet, and `bw.ui` builds its widgets. So a package holds only the styles
that say where things go, and:

- commands are in the menu bar (`bw.setMenus`), with their shortcuts
- no colour is written for chrome or its text; a colour of its own has a light
  and a dark version
- unsaved work is told to the desktop (`bw.setDirty`, `bw.onSave`), which marks
  the title and asks before closing
- a file is opened and saved in the desktop's own panel

**Change the `id` before anyone else sees it.** It is the install key, the
application id and the folder name, so it is fixed for the life of the package
and two packages sharing one are the same application to every BeanWeb that
meets them. The default is a placeholder that reads as one for that reason.

`init` never writes over an existing directory: a second `init` on a package
you already have fails and touches nothing.

A `<dir>` argument to the build is a directory in `pkgs/`, or a path to one
anywhere — so a package scaffolded with `--into` still builds, and so does one
that has moved to its own repository. `--dist <dir>` puts the `.pkg`
somewhere other than `pkgs/dist`.

## CI

`.github/workflows/packages.yml` builds these on any change to `pkgs/` or to
`src/lib/packages/` — the format itself, because a change there can make a
package that built yesterday unreadable — and on demand from the Actions tab.

It attaches a **packages** artifact holding every `.pkg`, a `SHA256SUMS` and a
`packages.json` manifest. The build is verified by reading each archive back
through Coffee Shop's own reader, so what you download is known to install
and not merely known to exist. Checksums are taken last, after the step that
rebuilds them, which the byte-stable build is what makes meaningful.

`node pkgs/build.mjs --json` is what the workflow uses: one JSON array on
stdout and nothing else, with failures on stderr and a non-zero exit.

## iconedit

**IconEdit** — a pixel editor for icons on the same 32-unit grid BeanWeb draws
its own on. It is the worked example: plain ES2020 with no build step, and little
in it but the editor.

- `bw.openPanel` and `bw.savePanel` for `.bicon` files, wherever they are kept
- `bw.setMenus` for the menu bar and every shortcut; `bw.ui` for the rest
- `bw.setDirty` and `bw.onSave`, so closing asks and can save
- `bw.ready().path` to load the document Tracker opened it on
- *Export SVG…* writes a drawing that opens in Draw, with the panel narrowed to
  `.svg`

It asks for `documents` and not `fs`, because it keeps nothing of its own: it
reaches the files the user picks and no others. Icons saved by version 1.0 are
in `/boot/home/packages/com.beanweb.iconedit/`, where *Open…* starts while
there are any.

### The `.bicon` format

Text, so one opens in StyledEdit and reads as a picture of itself:

```text
beanicon 1 32
................................
..........5555555555............
```

A header line of `beanicon <format> <size>`, then one line per row and one
character per pixel: a hex digit indexes the sixteen-colour palette in
`main.js`, and `.` is transparent. The palette is part of the format —
appending to it is safe, reordering it silently recolours every icon ever
saved.

## wireup-cafe

**WireupCafe** — a network planner. Drag in switches, routers, access points,
internet lines and clients, pull cables from port to port, and it shows what
speed every cable and every client really gets, what is holding it back, and
how to wire the same gear better.

- `index.html` holds the markup and the styles; `main.js` is the program
- The half of `main.js` between its `engine` markers is pure, and
  `tests/wireupcafe.test.ts` cuts it out and runs it. Nothing in there may use
  the DOM, `bw` or anything below the closing marker
- Closing asks about unsaved work, but a tab that goes away does not, so every
  change is also written to a draft in its own folder and picked up by the next
  window. *Don't save* drops it (`bw.onDiscard`)
- It opens and saves `.wireup` files anywhere through the desktop's panels. One
  outside its own folder can only be reached while its window is open, so after
  a restart that plan is back as a copy with no file of its own
- The canvas has a light and a dark roast, as variables in `index.html`

Which edge of a card a port is on is worked out from the plan and never saved:
`sidesOf` puts a port on the edge that faces what its cable goes to, so uplinks
point up, the rest hang below, and two cards side by side are joined left to
right. An edge with no room left hands its ports back to the usual one. *Tidy
Up* lays a plan out the same way, with the internet lines along the top.

Cables are *Curved* or *Straight*, a choice in the *View* menu. It belongs to the
person and not the plan, so it is in `settings.json` in the package's folder
and never in a `.wireup` file. Straight ones come from `routeSquare`: level and
upright stretches with 90 degree corners, around the cards where there is room
and beside each other. In a crowded plan one can still pass behind a card.
While a card is dragged only the cables near it are routed again, and the rest
settle when it is let go.

What the numbers mean:

| | |
|---|---|
| A cable | runs at the speed of its slower port |
| A path | runs at the speed of its slowest cable |
| Devices joined in a ring | keep the fastest cables that make a tree; the rest are spare |
| A device that is neither a switch nor a router | uses one cable |
| An internet line | is a thing of its own with one port, never a role of a router. Clients reach it only by a path that passes a router |
| Wi-Fi networks on one band of one device | share that radio's airtime |
| The score | is what the wiring gives over what the hardware allows, between every pair of clients and out to the internet |

Wi-Fi rates are round real-world figures from a table, not the number on the
box. VLANs, bonded cables and wireless links between access points are not
modelled.

### The `.wireup` format

JSON with a `"wireup": 1` version, then `nodes`, `links` (cables, as two
`[node, port]` ends) and `airs` (a client on a Wi-Fi network). Speeds are in
Mbit/s. A file with a higher version is refused rather than read in part,
which is what leaves room to add VLANs later.
