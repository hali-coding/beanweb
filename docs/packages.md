# BeanWeb packages

A package is an application a user installs into BeanWeb themselves. It is a
zip file named `.pkg` — R5's own installer extension — holding a manifest, an
entry script, and whatever else the app needs.

This document is the format. It exists so that a package built by something
other than BeanWeb still installs, and so whoever builds a package **store**
later has a specification rather than a codebase to read.

## Layout

```text
beanpaint.pkg
├── manifest.json     required
├── main.js           required — the entry named by the manifest
├── index.html        optional — markup placed in the body before the script
├── icon.svg          optional — 32-unit grid, like BeanWeb's own icons
└── …                 anything else, stored and available to the app
```

## manifest.json

```jsonc
{
  "format": 2,                      // required; 2 gets the widget library, below
  "id": "com.example.beanpaint",     // required; reverse-DNS, lower case
  "name": "Bean Paint",              // required; ≤ 48 characters
  "version": "1.0.0",                // required
  "kind": "sandboxed",               // required; the only kind today
  "entry": "main.js",                // required; a path inside the archive

  "publisher": "Example",
  "summary": "A small painting program.",
  "description": "A longer pitch, shown only in the detail pane.\nMay hold its own line breaks.",
  "icon": "icon.svg",
  "window": { "defaultW": 480, "defaultH": 360, "minW": 240, "minH": 180 },
  "singleton": false,                // reuse one window instead of opening more
  "extensions": [".bpaint"],         // file types this app opens
  "permissions": ["fs", "documents"], // shown to the user before installing
  "documents": [".bpaint", ".svg"],  // what the `documents` permission is for

  "editions": ["pro"],               // BeanWeb Pro only; leave out to run everywhere
  "backend": {                       // Pro apps only -- see docs/pro-apps.md
    "image": "ghcr.io/acme/crm@sha256:…",  // pinned by digest, never by tag
    "port": 8080,
    "database": true,
    "health": "/health",
    "schemaVersion": 2
  }
}
```

`format` is what the package is written for. **2** is a package that uses the
desktop's own stylesheet and theme (**The widget library**, below). **1** is
one from before there was any: it still installs and runs, gets a bare white
page, and stays light when the desktop goes dark, because colours it did not
choose under text it did would be worse. A BeanWeb older than format 2 refuses
to install a package that asks for it, and says why.

`editions` names the BeanWebs a package runs on. Absent, it runs on all of
them. `["pro"]` makes it **Pro only**: Coffee Shop tags it, and the desktop
edition lists it but refuses to install it, from the catalogue and from an
upload alike.

`backend` describes a **Pro app**'s service: a container the organisation's
BeanWeb Pro server runs once for everybody, which the package reaches through
`bw.api`. It requires `editions` to include `"pro"`, and its image must be
pinned by digest -- a tag can be re-pointed after an admin agreed to deploy
what it named. `docs/pro-apps.md` is the whole contract: the gateway, the
identity the service is handed, its database schema, and how it is deployed
and upgraded.

`id` is the install key, the application id and the folder name, so it is fixed
for the life of the package: changing it publishes a different app rather than
an update.

`permissions` is the one field the user is asked about before anything is
installed. **Permissions**, below, is what the entries mean.

`summary` and `description` are both optional and both shown by Coffee Shop,
but for different jobs: `summary` is the one line that fits beside a listing,
`description` is the longer pitch shown only in the detail pane, where line
breaks in it are kept. A package can carry either, neither, or both.

## Limits

| | |
|---|---|
| Archive | 2 MiB |
| Unpacked total | 8 MiB, checked from the zip's declared sizes before decompressing |
| Icon kept in the index | 16 KiB |

## How a package runs

In an `<iframe sandbox="allow-scripts">` with **no** `allow-same-origin`, which
puts it on an opaque origin: it cannot read BeanWeb's `localStorage` or
IndexedDB, and `parent.localStorage` throws. The frame's document also carries
`default-src 'none'; connect-src 'none'`, so what a package is allowed to read
stays with it. That policy does not stop a frame navigating itself to an
address with data in it, so BeanWeb's own page adds `frame-src 'none'`, which
does.

No policy covers WebRTC, so it is closed another way. The frame's `script-src`
lists the hash of each script in the package, and each of those starts with a
line that removes `RTCPeerConnection`. A frame made inside the package's own
has the same list, so no other script runs there either. What that means for a
package:

- An inline handler (`onclick="…"`) does not run. Use `addEventListener`.
- A `<script>` added while running does not run, nor do `eval` and
  `new Function`. A plain `<script>` in `index.html` does.
- `<script type="module">` does not run.

**One way out depends on the browser: the name of a host.** A browser may look
a name up, or connect to it, before it refuses the request, and data can be
written into the name. BeanWeb is served with a `Connection-Allowlist` header
that is checked first. Chrome and Edge have it from version 152. In Firefox and
Safari, or from a server that does not send the header, a hostile package could
still send out a little at a time of what it was allowed to read. Give files
only to packages you trust.

The entry script runs at the end of `<body>`, so `document.body` exists.

Two things a page normally does are blocked by that sandbox, and a package has
to work around both. There is no `allow-modals`, so `alert()`, `prompt()` and
`confirm()` do nothing: use `bw.alert`, or draw a sheet of your own. There is
no `allow-forms`, so **a `<form>` never submits**. The browser blocks the
submission *before* the `submit` event fires, so an `onsubmit` handler never
runs, not even one that calls `preventDefault()`. Use plain buttons and handle
Enter yourself.

Coffee Shop says all of this to the user in *Help → About Packages*. That
window is this section in plain words, so a change here belongs in
`src/apps/PackageHelp.tsx` too.

## Permissions

`permissions` is what a package asks the host to do on its behalf. It is
declared in the manifest rather than requested at runtime so that the whole ask
can be shown to the user *before* the package is on their disk.

| Permission | What the user is told |
|---|---|
| `fs` | Read and write files in its own folder |
| `documents` | Open and save *.bicon and .svg* files that you choose |
| `backend` | Talk to its own service on your organisation's BeanWeb server, signed in as you |

That is the entire list today.

A permission is not what keeps a package honest. The sandbox and the CSP are,
and they hold whether or not the manifest is truthful — a package that omits
`fs` and calls `bw.fs.read` anyway is refused just the same. What a permission
does is two narrower things: it is the sentence the user agrees to, and it is
the switch the bridge checks before it will answer a verb at all.

### Granted without asking

`ready`, `setTitle`, `close`, `alert`, `setMenus`, `popupMenu`, `setDirty`,
`onSave` and `onDiscard` need no permission, and a package that declares none
still gets them all. None reaches anything of the user's: they report what the host already told
the guest, act on the guest's own window, or draw a menu or a modal the user
answers themselves.

There is no permission for the network, and there is not going to be one. The
guest document carries `connect-src 'none'`, so *may this app go online* is not
a question this format can ask. `backend` is not that question either: it
reaches exactly one destination, the package's own service, which the host
chooses -- see below.

### What `fs` grants

The four `bw.fs.*` calls, and nothing else. It is checked in
`lib/packages/bridge.ts` before the verb is dispatched, so a package without it
gets a rejected promise rather than a partial write. It also decides whether
`/boot/home/packages/<id>/` is created at all: a package that cannot write does
not leave an empty folder behind.

`fs` says *whether*, never *where*. The scope is fixed by the host and enforced
separately, by resolving every path the guest names and comparing it against:

- `/boot/home/packages/<id>/` — the package's own folder, and
- the one document the window was opened on, if there is one.

Nothing widens that. A package that wants `/boot/home/documents` cannot ask for
it: there is no wording for it in the manifest, and `resolveForPackage` would
refuse the path even if there were. Which is why the table above says *its own
folder* — the label is the promise, and the promise is the whole grant.

### What `documents` grants

`bw.openPanel()` and `bw.savePanel()`, which show the desktop's own file panel,
titled with the package's name. The file the user picks there can then be read
and written with `bw.fs`, and that is the whole of it:

- **Picking the file is the consent.** Nothing is reachable because of its type;
  the types in `documents` only narrow what may be picked. There is no wildcard,
  at most eight types, and the install prompt names every one.
- **One exact path, for one window.** It is forgotten when the window closes, so
  a path kept in a settings file is no use next time: ask again.
- **Never** the folder it is in, the files beside it, or deleting it. Nor any
  file in another package's folder, which the panel refuses to give.
- The type is checked on the path that comes back, not only in the panel's list,
  so typing another name into the panel changes nothing.
- One panel at a time, and only from the window in front.

Replacing a file that exists is asked about by the panel. A file on the shared
drive is saved against the version that was picked, so somebody else's change is
asked about rather than overwritten. `documents` does not include `fs`: a
package that keeps nothing of its own needs only the first, and can still read
and write the document Tracker opened it on.

### What `backend` grants

`bw.api`, and only on BeanWeb Pro. The host sends the request to the Pro
server's gateway at `/api/pro/apps/<id>/<path>`, which checks that the user is
signed in and allowed the app, signs who they are for the service, strips the
session cookie, and forwards it to the service the organisation deployed for
that id (`docs/pro-apps.md`). The package names a *path*, never a host:
`normaliseApiPath` in `lib/packages/bridge.ts` refuses a scheme, `//`, any `..`
segment (an encoded one too) and a backslash, so there is no route from one
app's service to another's, or to the Pro server's own routes.

In the desktop edition there is no server, no transport is installed, and every
call is refused with *This app needs BeanWeb Pro*. A request body is capped at
256 KiB and an answer at 1 MiB.

### Unknown entries

An unknown permission is a **warning, not an error**. It is simply not granted,
so a package built against a later BeanWeb installs and runs with less rather
than not at all — the forward-compatible direction, because the failure is the
safe one. It is also left out of the list shown to the user: a line naming
access that was never granted would be worse than no line.

### How it reaches the user

Installing raises a confirmation naming the package, its publisher and every
permission it asks for, as *It will be able to…* — or *It has asked for no
special access*, which is a thing worth saying out loud. Cancel is a real
answer; nothing is written until Install is pressed.

After that, Coffee Shop's *Installed* tab carries the same list under
**Access**, so the ask is answerable later and not only in the moment. Its
*Help → About Packages* window is the third telling: what a package can never
do, and what each grant actually reaches, for someone deciding before there is
a package selected at all.
Installing over an existing package re-asks with the *new* manifest's list, so
a version that wants more has to be agreed to again.

### Adding one

1. `Permission`, `PERMISSIONS` and `PERMISSION_LABELS` in
   `lib/packages/types.ts`. The label is the security-relevant part: it is the
   whole of what the user knows about the grant, so it has to describe the
   scope the bridge actually enforces, not the verb's name.
2. The gate in `lib/packages/bridge.ts`, as a set of verbs checked before the
   dispatch — `FS_VERBS` is the pattern. Refuse at the door, so a half-done
   operation is not a state the host can be left in.
3. A row in the table above.
4. A line in *What it may ask for* in `src/apps/PackageHelp.tsx`. That window
   is the only description of the grant a user reads outside the install
   confirmation; a permission missing from it is one nobody was told about.

Older BeanWebs will treat it as an unknown entry and not grant it, which is the
behaviour that makes adding one safe.

## The `bw` API

Every call returns a promise. Rejection carries the host's reason.

```js
await bw.ready()                       // { pkgId, root, path }
await bw.setTitle('Untitled 1')        // the window tab; trimmed to 64 chars
await bw.close()                       // asks the window to close
await bw.alert(text, kind, buttons)    // kind: 'info' | 'warn' | 'stop'
                                       // resolves the index of the button pressed
```

### Menus

```js
await bw.setMenus([
  { title: 'File', items: [
    { label: 'Open…', shortcut: 'Alt+O', onSelect: open },
    { label: 'Save', shortcut: 'Alt+S', disabled: !dirty, onSelect: save },
    { separator: true },
    { label: 'Close', shortcut: 'Alt+W', onSelect: () => bw.close() },
  ] },
  { title: 'View', items: [{ label: 'Grid', checked: grid, onSelect: toggleGrid }] },
])
element.oncontextmenu = (e) => bw.popupMenu([{ label: 'Delete', onSelect: remove }], e)
```

The desktop draws both, above the frame and over it, so they are its own menus.
Call `setMenus` again whenever something in them changes; it replaces the lot.
`popupMenu` takes the event that asked for it (or anything with `clientX` and
`clientY`), resolves to the item picked or `null`, and opens only while the
frame has the keyboard.

**A `shortcut` is bound as well as shown**, so do not handle the key again. It
may use Alt and Shift; one with Ctrl is the browser's and is dropped.
`Alt+S`, `Alt+Shift+Z`, `F2` and `Del` are the forms. One without `Alt` is left
to a text field that is being typed in, `F` keys excepted. `Alt+W` and
`Alt+Tab` are the desktop's: it closes and switches windows with them whatever
the package does, and the package never sees them.

Labels are plain text, cut at 64 characters; a window has at most 8 menus of 40
items. Declaring `"format": 2` is enough to know `setMenus` is there; a package of
format 1 should check first.

### Unsaved work

```js
bw.onSave(async () => { … })   // return false, or throw, if it was not saved
bw.onDiscard(async () => { … }) // *Don't save*: drop any draft kept of it
await bw.setDirty(true)        // and setDirty(false) once it is saved
```

While dirty, the title carries BeanWeb's ` *` (leave your own out) and closing
the window asks *Cancel / Don't save / Save*, on every route: the close box,
`Alt+W`, `bw.close()`, Shut Down and uninstalling. *Save* runs the `onSave`
function; without one it is not offered. *Don't save* runs `bw.onDiscard(fn)`, for
a package that keeps a draft and must drop it, and waits for it half a second at
most. A package that has not answered *Save* after some eight seconds, not
counting time a panel or an alert is up, is reported as not answering and can be
closed anyway.

With the `fs` permission, and **only** inside `/boot/home/packages/<id>/`:

```js
await bw.fs.read(path)                 // string, or null
await bw.fs.write(path, content)       // rejects if it was not saved
await bw.fs.list(path)                 // array of names
await bw.fs.remove(path)               // boolean
```

With the `backend` permission, on BeanWeb Pro only -- the package's own service:

```js
await bw.api.get('companies')                  // parsed JSON; rejects on 4xx/5xx
await bw.api.post('companies', { name: 'Acme' })
await bw.api.put(path, data); await bw.api.patch(path, data); await bw.api.del(path)
await bw.api.request('GET', 'export.csv')      // { status, contentType, body }
```

The JSON helpers reject with the service's `{ "error": "…" }` message, and the
error carries `status`. `request` resolves whatever the status, for a package
that wants to look at it itself.

With the `documents` permission:

```js
const file = await bw.openPanel()              // { path, name }, or null
const file = await bw.savePanel('Untitled')    // the same; the type is added
await bw.savePanel('icon', { types: ['.svg'] }) // only some of its types, for an export
await bw.fs.read(file.path)
await bw.fs.write(file.path, text)             // rejects if it was not saved
```

Paths are resolved inside the package folder and refused if they land anywhere
else, so `../` buys nothing. The folder itself cannot be removed. A package's
documents survive uninstalling it.

### The widget library

A package with `"format": 2` starts from a page that already holds the
desktop's own `tokens.css` and `widgets.css`, the panel colour, the font, and
`bw.ui`. These are the files the desktop is drawn with, so a button here is the
button in Preferences, and stays so.

```js
const { ui } = bw
document.body.append(
  ui.toolbar(ui.button('Add', add), ui.separator(), ui.select(['All', 'Mine'], { label: 'Show', onChange: filter })),
  ui.scroll(…),
  status = ui.statusLine('Ready'),
)
```

Every one returns a DOM element, and all text given to them is text, never
markup. What an options object holds beyond the names below is set on the
element (`disabled`, `title`, `id`, `class`, `onClick`, `aria-…`).

| | |
|---|---|
| `el(tag, props, ...children)` | any element; `data`, `style`, `class`, `onClick` and properties |
| `button(label, onClick, { isDefault, tool, pressed })` | `tool` is narrow, `pressed` makes it a toggle |
| `checkbox(label, { checked, onChange })` | a label; its `.input` is the box |
| `radios(label, choices, { value, onChange })` | has `.value` |
| `textField({ value, label, multiline, onInput, onEnter })` | an `input`, or a `textarea` |
| `select(choices, { value, label, onChange })` | has `.setOptions(choices, value)` |
| `list(items, { selected, label, onSelect, onOpen })` | `{ id, label }` items, arrow keys; `.setItems`, `.select`, `.selected` |
| `tabs(items, { selected, onSelect })` | `.select(id)`, `.setLabel(id, …)`, `.selected` |
| `box(label, …)`, `row(…)`, `column(…)`, `scroll(…)`, `field(label, control)` | layout |
| `toolbar(…)`, `separator()`, `spacer()` | |
| `statusLine(…)` | the strip at the foot; `.set(…)` |
| `progress(value, max)` | `.set(value, max)` |
| `prompt(title, value, { label, ok, maxLength, check })` | one line of text, or `null` |
| `sheet({ title, content, ok, cancel, width, submit })` | the window's own modal, below |

`sheet` resolves to what `submit` returned (`true` without one), or to `null`
when cancelled. It stays open while `submit` is pending, if it returns `false`,
and if it throws, when the message is shown. Enter is OK and Esc is Cancel. The
package's menus and shortcuts wait while one is open. For a plain question use
`bw.alert`.

Markup of your own can use the same classes: `b-button` (`b-button--default`,
`b-button--tool`, `aria-pressed`), `b-textcontrol`, `b-select`, `b-toolbar`,
`b-tabs`/`b-tab`, `b-list`/`b-list-item` (`data-selected`), `b-table`, `b-box`,
`b-statusline`, `b-scroll`, `b-field`, `b-hgroup`, `b-vgroup`, `b-spacer`,
`bevel-raised`, `bevel-sunken`.

### Colours and the theme

Write no colour for anything that is part of the window. Use the desktop's
names, and dark mode follows live, without the page reloading:

| | |
|---|---|
| `--panel`, `--panel-text`, `--panel-text-dim`, `--panel-text-faint` | the window and the words on it |
| `--document`, `--document-text` | paper: text areas, canvases, cards |
| `--list-bg`, `--list-selected`, `--list-selected-text` | lists |
| `--panel-lighten-1/2/max`, `--panel-darken-1/2/3` | bevels only, never text |
| `--navigation`, `--mark`, `--tab-active`, `--scrim`, `--shadow-cast` | focus, checks, the yellow, modals |
| `--alert-stop`, `--alert-warn`, `--alert-info` | stripes and marks, not text |
| `--hairline`, `--font-plain`, `--font-fixed`, `--fs-small` | |

`styles/tokens.css` has them all. A colour of your own needs both versions:

```css
:root { --late: #a3261b; }
:root[data-theme="dark"] { --late: #ffb3a8; }
```

For a canvas, which CSS cannot reach:

```js
bw.theme()                 // { name: 'light' | 'dark', colors: { panel: '#d8d8d8', … } }
const stop = bw.onTheme((theme) => draw(theme))
```

Artwork, and the playing surface of a game, keep colours of their own whatever
the theme, as Tetris and Terminal do.

### The opened document

A package that claims an `extensions` entry is launched with the file the user
double-clicked in Tracker. `bw.ready()` reports it as `path`, and that one file
is readable and writable even though it is outside the package folder — the
double-click is the consent, the same way choosing a file from a panel is.

It is the *only* exception, and it is narrow: the path must be named exactly,
there is no relative route to it, nothing else in its directory is reachable,
and it cannot be deleted. Opening a document in an editor grants editing it,
not throwing it away.

`path` is `null` when the window was not opened on a document. The value comes
from the host, never from the guest — no verb here opens a window.

## Adding a source

`PackageSource` in `src/lib/packages/source.ts` is two methods:

```ts
interface PackageSource {
  readonly id: string
  readonly name: string
  readonly browsable: boolean
  list(query?: string): Promise<PackageListing[]>
  fetch(id?: string): Promise<Uint8Array | null>
}
```

`UploadSource` is the only unbrowsable one — `list()` returns `[]` and
`fetch()` opens a file picker. `coffeeShopSource`
(`lib/packages/coffeeshop.ts`) is the second: browsable, backed by an HTTP
endpoint, and it and its backend (`coffeeshop/`, a standalone Node service —
see `coffeeshop/README.md`) are the worked example of this section rather
than a hypothetical. The app both live in, **Coffee Shop** (`apps/CoffeeShop.tsx`),
is the one place a package is installed, removed or browsed from — its *File*
menu renders an "Install from…" item for every non-browsable source via
`listSources()`, and its *Browse* tab is `coffeeShopSource`'s catalogue,
directly. A *third* source — a different store, say — implements the same
interface and shows up in the File menu the same way `UploadSource` does if
it is not browsable; a browsable one needs a pane of its own the way *Browse*
is `coffeeShopSource`'s, because `list()` alone is not a UI. `installPackage`
takes bytes regardless of which kind, so nothing below either path changes.

Not addressed here, and needed before a store is trustworthy: **signing**.
`publisher` is an unverified string today, in an uploaded `.pkg` and in Coffee
Shop's catalogue alike.

## Starting one

```bash
node pkgs/build.mjs init bean-paint --name "Bean Paint" --ext .bpaint
node pkgs/build.mjs bean-paint
```

The first writes a package directory — manifest, entry script and icon — that
already builds and runs; the second packs it into `pkgs/dist/<id>.pkg`. Set
your own `id` before publishing: the default is a `com.example.` placeholder,
and the id is the install key. `pkgs/README.md` has the options.

Neither command is part of BeanWeb — `pkgs/build.mjs` imports nothing from
`src/`, so a package it scaffolds can live in its own repository and build
there with a copy of the script.

## A worked example

`pkgs/iconedit` is a complete package — a pixel editor for icons — with its own
standalone build script that imports nothing from `src/`. See `pkgs/README.md`.
