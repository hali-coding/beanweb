---
name: run-beanweb
description: Build, run, screenshot and drive BeanWeb — the BeOS R5 tribute desktop. Use when asked to run, start, launch, screenshot, smoke-test, or interactively drive the app; to verify a UI change in a real browser; or to check that an app (Tracker, Terminal, StyledEdit, BASIC, Tetris, Claude) actually works end to end.
---

# Running BeanWeb

BeanWeb's desktop edition is a static Vite + React app — a BeOS R5 desktop that
runs entirely in one browser tab. No backend, no database, no services. This
skill drives that edition; the Pro edition needs its servers, which
`npm run pro up` starts (see `CLAUDE.md`).

**Drive it with the committed driver**, not by starting a dev server and
looking at a window:

```
.claude/skills/run-beanweb/driver.mjs
```

It boots the dev server, drives real Chrome via `playwright-core`, and writes
PNGs. All paths below are relative to the repo root.

## Prerequisites

Node 24 and Google Chrome. The driver finds the installed Chrome through
Playwright's `channel: 'chrome'`, so **no browser download is needed** and
`npx playwright install` is not required.

```bash
npm install          # includes playwright-core, the driver's only extra dep
```

## Verify the code before driving it

```bash
npm run typecheck    # tsc -b
npm test             # vitest
npm run build        # tsc -b && vite build -> dist/
```

## Run — agent path (use this)

### Full smoke flow + screenshots

```bash
node .claude/skills/run-beanweb/driver.mjs smoke
```

Boots the desktop, opens Terminal / BASIC / Tetris, runs a program, drags a
window, and writes PNGs to `.claude/skills/run-beanweb/shots/`. Prints a
PASS/FAIL line per check and exits non-zero if any fail. The checks are written
into `driver.mjs` and can fall behind the app: when one fails, compare the two
before you report a bug.

### One screenshot

```bash
node .claude/skills/run-beanweb/driver.mjs shot boot-check
# shot -> .claude/skills/run-beanweb/shots/boot-check.png
```

### Interactive — pipe commands to the REPL

This is the flexible path. Commands are read from stdin, one per line:

```bash
node .claude/skills/run-beanweb/driver.mjs repl <<'EOF'
open Terminal
type .term-input tree /boot/home/basic
key .term-input Enter
sleep 400
eval [...document.querySelectorAll('.term-line')].at(-1).textContent
ss terminal-tree
errors
quit
EOF
```

| Command | Effect |
|---|---|
| `open <AppName>` | launch via the Deskbar menu — `Tracker`, `Terminal`, `StyledEdit`, `BASIC`, `Tetris`, `Claude` |
| `click <sel>` / `dblclick <sel>` | mouse |
| `upload <sel> <path>` | click `<sel>`, then answer the file picker it opens with `<path>` — e.g. Coffee Shop's *File → Install from This computer…* |
| `type <sel> <text>` | fill an input/textarea |
| `key <sel> <Key>` | e.g. `key .term-input Enter` |
| `text <sel>` / `count <sel>` | read the DOM |
| `eval <js>` | run JS in the page, print the JSON result |
| `viewport <w> <h>` | resize the page, e.g. `viewport 320 480` for the narrow layout (starts at 1280x820) |
| `ss [name]` | screenshot into `shots/` |
| `sleep <ms>` | wait |
| `errors` | console errors and failed requests seen so far |
| `quit` | close browser + dev server |

End with `quit`, or the end of the input: either closes Chrome and stops Vite.

## Useful selectors

| What | Selector |
|---|---|
| A window / its title / active one | `.b-window`, `.b-window-title`, `.b-window--active` |
| Window tab, close box, zoom box | `.b-window-tab`, `.b-window-close`, `.b-window-zoom` |
| Deskbar logo (opens the app menu) | `.b-deskbar-logo` |
| Menu popup and its items | `.b-menu`, `.b-menu-item` |
| Alert text and buttons | `.b-alert-text`, `.b-alert-buttons .b-button` |
| Terminal input / output lines | `.term-input`, `.term-line` |
| BASIC source / status | `.basic-source`, `.basic-state` |
| BASIC Run/Stop buttons | `.basic-bar button` |
| BASIC screen window / its canvas | `.bscreen`, `.bscreen-canvas` — PRINT output is drawn here, not in the DOM, so read it with `ss` after `click .bscreen-status`, which brings it in front of the editor |
| Tetris cells | `.tetris-field .tetris-cell` |

## Run — human path

```bash
npm run dev          # http://localhost:5173/
```

Opens nothing on its own; you browse to it. Useless for an agent — there is no
way to observe or click from the shell, which is why the driver exists.

## Gotchas

- **The driver needs no display server or downloaded browser.** It runs
  `playwright-core` headless with `channel: 'chrome'` against the installed
  Chrome. Do not reach for `xvfb-run`, `apt-get`, or `npx playwright install`.
- **Vite silently moves to the next free port.** If 5173 is taken it starts on
  5174 with no error, and a driver hard-coded to 5173 attaches to whatever
  *else* is serving. The driver pins `--port 5199 --strictPort` so a busy port
  is a loud failure instead of a wrong one. Stale dev servers from earlier
  sessions are common here — check before blaming the app.
- **`spawn('npm', …)` needs `shell: true` on Windows**, or it fails with
  ENOENT. That is why the driver sets it.
- **Running the driver can kill a dev server you already had open.** Observed:
  a `npm run dev` server on 5174 died with a bare `exit code 1` and no error
  text during a driver run. The driver starts its own Vite, and both share
  `node_modules/.vite` — the second one logs "Re-optimizing dependencies" and
  rewrites that cache underneath the first. Different ports do not save you.
  Either stop your dev server before running the driver, or expect to restart
  it afterwards.
- **Chrome requests `/favicon.ico` on its own and the project ships none**, so
  every run logs a 404 console error. It is not an app defect; the driver
  filters it and says so. Don't chase it.
- **A console error's text has no URL** — Chrome's message is just "Failed to
  load resource: … 404". The URL is on `msg.location().url`, and without it the
  message is unactionable. The driver joins them.
- **`.basic button` also matches the menu bar.** `.b-menubar-item` elements are
  `<button>`s, so a selector like `.basic button` finds the *Run menu title*,
  not the Run button — clicking it does nothing (the menu opens on
  `pointerdown`). Scope to `.basic-bar button`. The same trap applies in
  `.tracker`, `.sedit` and `.claude`.
- **Playwright's 30s default timeout makes a typo'd selector feel like a hang.**
  The driver sets 5s; this app renders instantly, so anything slower is a bad
  selector.
- **A multi-line BASIC program cannot be typed with `type`**, which joins its
  arguments with spaces. Set `.basic-source` through `eval` with the native
  value setter plus an `input` event, or React never sees the change. Mind the
  double escaping: a `\` in the heredoc reaches JS as an escape and vanishes,
  so integer division needs `\\\\` — or use `INT(a / b)` and avoid it.
- **The screen window opens with the BASIC editor and closes with it**, for a
  program that only prints too. If the user closed it, a program that draws, or
  *Run → Show screen*, brings it back.
- **Apps retitle themselves on mount**, so don't wait on a window title after
  launching: StyledEdit becomes `Untitled`, BASIC `Untitled.bas`, Tracker the
  folder name. Wait on `.b-window` count instead.
- **The virtual filesystem persists in `localStorage`.** A fresh browser context
  each run means a clean disk; if you reuse a profile, earlier edits survive.
  *About BeanWeb → Factory Reset…* restores the seeded contents, and also wipes
  settings, installed packages and game progress.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `dev server exited (1)` with `Port 5199 is already in use` | Another driver run is still going, or one was killed outright (`kill -9`) and left its Vite behind. Stop that one. |
| `browserType.launch: Chromium distribution 'chrome' is not found` | Chrome isn't installed where Playwright looks. Install Chrome, or edit `driver.mjs` to pass `executablePath` instead of `channel`. |
| `locator.* Timeout 5000ms exceeded` | Wrong selector (usually). Check the table above; `count <sel>` returning `0` confirms it. |
| Smoke fails only on `no console errors` | Run `errors` in the REPL to see the URL. A bare favicon 404 is filtered already, so anything reported is real. |
| Chrome/node processes left running | The driver was killed outright (`kill -9`); any other exit stops Vite. Kill them by hand. |

## The driver

`.claude/skills/run-beanweb/driver.mjs` — one file, no build step. Screenshots
land in `.claude/skills/run-beanweb/shots/` (gitignored). If it grows into
something the test suite wants to share, move it to `scripts/` or `e2e/` and
update this file.
