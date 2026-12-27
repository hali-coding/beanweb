---
name: create-pkg
description: Scaffold a new BeanWeb package — an installable `.pkg` application — from a plain-language description of what it should do. Use when asked to create, scaffold, start, or write a new package/app for BeanWeb's Coffee Shop, or when invoked as /create-pkg <purpose>.
---

# Creating a BeanWeb package

The arguments are the **purpose** of the app in plain language — e.g. `/create-pkg
a scratchpad for quick sums, like Calculator but keeps a running list` or
`/create-pkg a todo list that saves to its own folder`. There is no other input;
everything below is derived from that sentence.

A package is not part of BeanWeb — nothing in `src/` imports `pkgs/`, and
`pkgs/build.mjs` imports nothing from `src/`. `docs/packages.md` is the format
and the `bw` API; `pkgs/README.md` is the build tool. Skim both if anything
below is ambiguous, they are short.

## 1. Turn the purpose into a scaffold call

Pick, from the purpose sentence:

- **slug** — kebab-case, lowercase letters/digits/dashes, becomes the directory
  under `pkgs/` and the default id's tail.
- **name** — a short application name, Title Case, ≤ 48 characters.
- **summary** — one sentence, what it does.
- **extensions** — only if the purpose is clearly about editing *a kind of
  document* (a todo list that saves files, a small drawing tool). A pure tool
  with no document of its own (a calculator, a dice roller, a color picker)
  gets none. Invent a short extension that reads as belonging to the app, e.g.
  `.todo`, `.jots` — never reuse `.bicon`, `.wireup`, `.svg`, `.bas`, `.bcl`,
  which BeanWeb's own apps and packages already claim.

Then run:

```bash
node pkgs/build.mjs init <slug> --name "<Name>" --summary "<summary>" \
  [--ext <.ext>]
```

This writes `pkgs/<slug>/manifest.json`, `main.js` and `icon.svg` — already
building, installing and running, not a stub. Leave `--id` and `--publisher`
at their defaults; the id is a placeholder (`com.example.<slug>`) on purpose,
and whoever actually ships this decides both later.

## 2. Read what it wrote

Read the generated `pkgs/<slug>/main.js` before changing anything — it is a
complete worked pattern for the `bw` bridge (menus, file panels, unsaved work,
`bw.ui`) and the fastest way to see the shape
this format wants. You are about to gut its *content*, not its *structure*.

## 3. Replace the body with the actual purpose

Rewrite `main.js` to do what the purpose describes, keeping the file's own
constraints — they are load-bearing, not style:

- **Plain ES2020, one file, no build step, no imports.** The browser runs
  exactly what is in the zip.
- **Only `window.bw`** reaches outside the frame: `bw.ready()`, `bw.setTitle()`,
  `bw.close()`, `bw.alert(text, kind, buttons)`, `bw.setMenus()`,
  `bw.popupMenu()`, `bw.setDirty()`, `bw.onSave()`; with the `documents`
  permission `bw.openPanel()` and `bw.savePanel()`; and with `fs`
  `bw.fs.read/write/list/remove(path)` in its own folder. A Pro app has
  `bw.api` as well (below). Nothing else crosses the boundary.
- **No `alert()`, `confirm()`, `prompt()`.** The sandbox has no `allow-modals`.
  Ask a question with `bw.alert`, for one line of text with `ui.prompt`, and
  for anything longer with `ui.sheet`.
- **No `<form>`.** There is no `allow-forms` either, and a blocked
  submission never fires `submit`, so an `onsubmit` handler is dead code even
  with `preventDefault()`. `ui.sheet` handles Enter and Esc.
- **No network.** `connect-src 'none'` means `fetch` never leaves the frame. An
  app that needs a server is a Pro app: a package plus a service image, reached
  through `bw.api` (`docs/pro-apps.md`), which this scaffold does not make. If
  the purpose implies calling out anywhere else, that part cannot be built as a
  package; say so rather than writing a `fetch` that will silently fail.
- **Look like the desktop, which is the easy way.** Keep `"format": 2`: the page
  then has BeanWeb's own stylesheet, and `bw.ui` builds its buttons, fields,
  lists, tabs, boxes and status line. Put every command in the menu bar with
  `bw.setMenus` and a shortcut; the window's own buttons are for what is used
  all the time. A `<style>` block is for layout only. Never write a colour for
  chrome or its text -- use the tokens (`var(--panel)`, `var(--panel-text)`,
  `var(--document)`…), or it breaks in dark mode. A colour of the app's own
  needs a light and a `:root[data-theme="dark"]` value. Only artwork and a
  game's playing surface keep fixed colours. A canvas asks `bw.theme()` and
  redraws on `bw.onTheme()`.
- **Ask only for what it uses.** `documents` (with its list of types) is for
  files the user picks; `fs` is for what the app keeps for itself, like
  settings or a high score. A pure tool needs neither: drop the fields.
- **Say when there is unsaved work.** `bw.setDirty(true)` and `bw.onSave(fn)`
  are what make closing the window ask first. A package is asked about its permissions before install,
  so don't request one for the sake of the scaffold's habit.
- **If `extensions` is set**, use `bw.ready().path` for the opened document —
  it is the one file outside the package folder this app may read and write,
  named by Tracker's double-click. `path` is `null` when launched from the
  Deskbar instead; both cases need to work.
- Update the manifest's `summary`, `window` sizing (a calculator wants small
  and fixed-feeling; an editor wants room) and `icon.svg` if the generic
  window-glyph placeholder doesn't fit — a distinct icon is cheap and it's how
  the app is told apart in Tracker and the Deskbar.

## 4. Verify

```bash
node --check pkgs/<slug>/main.js      # syntax
node pkgs/build.mjs <slug>            # rebuild after every edit
npx vitest run tests/pkgs.test.ts     # the format itself still holds
```

`tests/pkgs.test.ts` checks of this package only that it is format 2 and has
menus — passing it proves the *build tool*, not the new app.
For the app itself, install and drive it in a real browser: the `run-beanweb`
skill's driver can open Coffee Shop, feed it `pkgs/dist/<id>.pkg` through
*File → Install from This computer…*'s file chooser, and launch the app from the
Deskbar. Its commands stop at the edge of the frame, so drive the inside with a
short `playwright-core` script that uses `page.frameLocator('.sandbox-frame')`.
This matters more here than almost anywhere else in
the repo — jsdom never executes an iframe's scripts, so nothing about whether
the entry script actually runs can be caught any other way. Look at it in
light and in dark (*Preferences → Appearance*), and switch with work in the
window: nothing may be lost. Do this rather
than reporting the package done on `node --check` and a build alone.

## Don't

- Don't invent a permission or bridge verb. `PERMISSIONS` in
  `src/lib/packages/types.ts` is the whole list, and a package cannot ask its
  way to more (see `docs/packages.md` → Permissions).
- Don't reach into `src/` from the package, or the reverse. The whole point of
  `pkgs/` is that it doesn't need to.
- Don't ship the scaffold's placeholder id. Mention it in the summary you give
  back, the way `init` already prints as a reminder.
