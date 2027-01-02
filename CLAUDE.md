# BeanWeb

A browser-resident tribute to the **BeOS R5** desktop: yellow partial-width window
tabs, grey beveled widgets, a Deskbar in the top-right corner. No backend — the
filesystem, shell, and window manager all run in the tab.

That is the **desktop** edition, and it is still the default build. The
**Pro** edition (`--mode pro`) is the same desktop with sign-in, users and
groups on a central server (`proserver/`) and a desktop that roams with its
user — see **Pro edition** below.

## Commits and pull requests

**Every commit message and every PR title MUST follow [Conventional
Commits](https://www.conventionalcommits.org/)**: `type(scope): summary`. No
exceptions for small changes, review fixes or docs.

- **Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`,
  `build`, `ci`, `chore`, `revert`. Nothing else.
- **Scope** is optional and names the area: `proserver`, `beancontainer`,
  `draw`, `basic`, `deploy`, `coffeeshop`, …
- **Summary** is lower-case, starts with an imperative verb and has no trailing
  period: `feat(beancontainer): let users choose how long their container runs`,
  not `feat(beancontainer): container lifetimes`.
- **A breaking change** takes `!` after the type or scope and a
  `BREAKING CHANGE:` footer.
- **One PR, one change.** A PR doing two unrelated things is two PRs; if it
  cannot be split, title it after the larger change and list both in the body.

Before pushing, read `git log --format=%s origin/main..HEAD` and reword any of
your own unpushed commits that break a rule. Check the PR title when you open
the PR, and again when its scope changes. `required.yml` checks that the title has
a valid type, and the squash merge turns the title into the commit message. Nothing
checks the rest of these rules for you.

## Commands

```bash
npm run dev        # Vite dev server with HMR
npm run pro up     # all of Pro in Docker, accounts included; `pro down` deletes it
npm run dev:pro    # the Pro edition (needs proserver/ on :8090)
npm run build      # tsc -b && vite build  -> dist/
npm run build:pro  # the Pro edition       -> dist-pro/
npm run preview    # serve the production build
npm run build:pkgs # pack pkgs/* into installable .pkg files
npm run typecheck  # types only
npm test           # vitest run  (1062 tests)
npm run test:watch # vitest, watch mode
```

CI runs typecheck -> test -> build (both editions) on every PR, and the Pro
server's, the deployer's, the CRM service's and the BeanContainer broker's suites against a Postgres
service container, and the Pro server's drives against RustFS (`.github/workflows/pr.yml`); `proapps.yml` pushes the Pro
app images on main,
and `.github/workflows/packages.yml` builds `pkgs/` into an installable
**packages** artifact when the packages or the format change. On main it also
publishes those exact files to the test server's Coffee Shop catalogue
(`/var/www/beanweb-pkgs`), so nothing in the store was copied there by hand.
It also runs after each successful `proapps.yml`, through `workflow_run`: the
repository's Actions policy lets only people and two bots start workflows, so
**a `GITHUB_TOKEN` dispatch is refused**, and the workflow that made it stays
green.
Publishing a GitHub release runs `release.yml`, one leg per edition and
architecture (amd64, arm64), each on a native runner.
Every leg builds `docker/Dockerfile`, where the `EDITION` build arg picks the
web build, the packages and the final stage, runs `docker/smoke.sh`
against the image, then pushes it untagged; a `publish` leg per edition tags
the two architectures as one image on Docker Hub, `halicode/beanweb`
(desktop: nginx plus a bundled Coffee Shop) or `halicode/beanweb-pro` (the
same, plus Postgres, proserver and two default local accounts). `pr.yml`
builds and smoke-tests the same four on every PR. The account
is the variable `DOCKERIO_USER` and the token is the secret `DOCKERIO_TOKEN`.
A manual run with `push` off only builds and tests.
`dockerhub-description.yml` has one leg per image: it publishes
`docker/hub/<image>.md` as each repository's Docker Hub overview. The token
needs Read, Write & Delete scope to do that. A new image is one more matrix
entry there, in both jobs of `release.yml` and in `pr.yml`'s `images`.

Deploys are `deploy-*.yml`. Test (`beanweb-test.halicode.com`) and prod
(`beanweb.halicode.com`) both run on sysweb1 behind nginx, a host **shared
with other sites**; prod deploys are manual. The reusable workflows take
`web_server`, `remote_user`, `bind_addr`, `compose_project` and `pkg_host_dir`;
their defaults still describe the legacy Apache box, kept as a way back until
it is decommissioned. Nothing in CI
writes to `/etc`; `deploy/README.md` is the by-hand half. On sysweb1: reload
nginx, never restart it, and prefix every path, port and name with `beanweb`.
The Pro edition has its own pair, `beanweb-pro-test.halicode.com` and
`beanweb-pro.halicode.com`, with the Pro server on `127.0.0.1:8084`/`8085`
(compose `beanweb-pro-test`/`beanweb-pro`, each with its own Postgres). Its
test deploys wait for the repository variable `PRO_DEPLOY_ENABLED`, and Pro
apps (appsd + the deployer) are switched on per GitHub environment by the
variable `PRO_APPS_ENABLED`, which has the server deploy write the app keys
into that host's `.env`. Both
GitHub environments deploy from `main` only, and `production` needs an
approval on every run. Server images build on `node:24-trixie-slim` (about
340 MB rather than 1.8 GB), and each backend deploy prunes the image it
replaced, filtered by its own compose project label so no other site's
images are touched. The Pro databases are dumped nightly by
`deploy/backup/` (installed by hand; `deploy/README.md`).

## Testing

`tests/` holds a Vitest + jsdom suite. `fs` and `desktop` are pure store tests;
`tetris` and `shell` render real components with Testing Library. `shell`
mounts the whole `<Desktop />` and drives it the way a user would. `graphics`
drives the BASIC screen through real BASIC source rather than calling `Screen`
directly — the bugs worth catching live in the seams between STEP, VIEW and
WINDOW, and a unit test on `Screen.pset` would miss every one.

Five things bite repeatedly here, all learned the hard way:

- **The Zustand stores are module singletons.** `tests/setup.ts` resets them
  and `localStorage` before every test, otherwise state leaks between tests.
- **Use `fireEvent.change` / `fireEvent.click`, never assign `.value` or
  `.checked` yourself.** React keeps a value tracker; writing the property
  first makes React see no change and silently skip `onChange`, so the
  component looks broken when it is fine.
- **Tetris needs `vi.useFakeTimers()`.** Gravity is an interval; on real timers
  the piece falls mid-assertion and tests race.
- **A tetromino does not always render four cells.** An I-piece spawns at
  `y = -1`, so rotating it at spawn puts one cell in the vanish zone above the
  field, which is legal and deliberately not drawn. Drop clear of the spawn row
  before asserting on cell counts.
- **Do not wait on a window title after launching an app.** Apps retitle
  themselves on mount (StyledEdit becomes "Untitled", Tracker the folder name).
  Wait on the window count instead.

jsdom has no layout engine, so `offsetWidth` is always 0. Anything about size,
position or overflow cannot be tested here and needs a real browser. jsdom has
no canvas either: `Screen` is pure data so its pixels test fine, but *that they
reach a canvas* does not, and the screen window's fit arithmetic cannot either.
Both have already been wrong while the suite was green — drive the browser.

## Architecture

```text
src/
  main.tsx    desktop entry: CSS in cascade order, then `import './boot'`
  boot.tsx    shared by both editions: `import './apps'`, packages, render
  pro/        the Pro edition's entry, login screen, server client and
              storage backend -- never imported by anything outside it
  styles/     tokens.css (R5 palette) + reset, widgets, wm, shell
  lib/        types.ts, icons.tsx (original 32-unit-grid SVGs), theme.ts,
              storage.ts (where every store's record goes: the seam
              the editions differ by), policy.ts (what the user may do),
              session.ts (Log Out's seam), edition.ts (the build flag),
              sharedDrive.ts (the organisation's drive: Pro's seam),
              drives.ts (what is mounted in the root: Pro's seam),
              ownDrives.ts (a user's own S3 drives: Pro's seam),
              container.ts (BeanContainer, for the factory reset: Pro's seam),
              documents.ts (saving a file someone else may have changed),
              disk.ts (factory reset: the confirmation and the wipe),
              keystore.ts (sealed storage for the API key),
              transfer.ts (import/export between the host and the disk),
              pins.ts (which apps may be pinned to the desktop),
              basic/ (the BASIC engine), beanchallenge/ (the game's rules),
              draw/ (the vector document model and the SVG file format),
              packages/ (the .pkg format and the sandbox protocol)
  store/      desktop.ts (windows, focus, modals), fs.ts (virtual FS),
              settings.ts (API key, model, theme),
              packages.ts (installed packages: index + payloads)
  wm/         BWindow, WindowLayer, useWindowGesture, useViewport
  widgets/    controls.tsx (Button, CheckBox, …), Menu.tsx (MenuBar + MenuPanel)
  apps/       registry.ts + one file per app + index.ts
  shell/      Desktop, Deskbar, DesktopIcons, Alerts, SavePanel, Shutdown,
              ThemeCurtain, useShortcuts
tests/        vitest + jsdom; setup.ts resets the stores between tests
proserver/    the Pro server (Node + Postgres): its own package, tests, Docker
proshell/     BeanContainer: the broker, its Docker daemon and the users' image
prodeployer/  runs Pro apps' services inside appsd (Docker-in-Docker)
proapps/      Pro apps' service images; proapps/crm is the sample
```

The CSS import order in `main.tsx` is load-bearing — `tokens` must come first,
and `shell`/`wm` override `widgets`. Do not reorder them.

The desktop's state lives in four Zustand stores in `src/store/`. `desktop.ts`
owns windows, z-order, focus and the alert queue. `fs.ts` owns a flat path-keyed
node map persisted to `localStorage` under `beanweb.fs.v1` (writes are debounced
250 ms). `settings.ts` owns the preferences and the API key, and `packages.ts`
the installed packages.

## Invariants

**A live drag must never re-render.** `useWindowGesture` snapshots the rect on
`pointerdown`, writes `transform`/`width`/`height` straight to the DOM node
inside a `requestAnimationFrame`, and calls `commitRect()` only on `pointerup`.
Dragging a window costs one style write per frame and zero reconciliation.
`DesktopIcons` uses the same pattern. If you move geometry into React state
during a gesture, you have broken the thing that makes this feel native.

**Never build fresh objects inside a `useShallow` selector.** `useShallow`
compares elements with `Object.is`, so a selector that `.map()`s into new object
literals allocates new elements every call, never matches, and spins into
"Maximum update depth exceeded". Select the raw slices and derive with `useMemo`
in the component — see `shell/Deskbar.tsx`, which was written the wrong way
first.

**Apps self-register.** Each app module ends with `registerApp({...})` and is
imported for side effects by `apps/index.ts`. `registry.ts` imports no app
components, so an app can call `launchApp()` on any other app without a cycle.

**Close goes through `requestClose`, never `closeWindow`.** An app holding
unsaved state registers a guard with `useCloseGuard(windowId, fn)`; the guard
returns `false` to cancel. `requestClose` consults it, so the tab's close box,
`Alt+W` and *File → Close* all get the same prompt — a per-app close handler
would only cover one of the three. `closeWindow` is the unguarded escape hatch
and should stay that way. Guards live in a module-level Map (`lib/closeGuards`)
rather than the store because they are functions nothing renders, and are read
through a ref so they never see a stale `dirty` flag.

## Shut Down

The Be menu ends with *Restart* and *Shut Down*, and both run one sequence:
confirm, quit every window front-most first, then park. Shut Down parks on a
window that says it is now safe to turn off your browser tab, with a **Reboot
System** button that Enter also triggers — R5's final dialog, which is where the
wording comes from. Restart skips the parked window and boots straight back up.

- **The sequence closes windows with `requestClose`, never `closeWindow`**, so
  an app holding unsaved work gets the same prompt its close box would give it.
  If the guard says no, the whole shutdown is abandoned rather than the window
  killed — what R5 did when an application refused to quit. This is the reason
  `--z-shutdown` (9850) sits *below* `--z-alert` (9900): the guard's prompt has
  to paint on top of the shutdown screen, not behind it.
- **The store is synchronous; the view paces it.** `beginShutdown` sets the
  state and `quitNext()` quits exactly one window, so a test can step the
  sequence a window at a time with no timers. Only `shell/Shutdown.tsx` owns the
  interval that calls it. `quitNext` keeps a module-level re-entry guard because
  the interval keeps ticking while one step is awaiting a close guard's alert.
- **The window is a replica, not a managed window.** It has no entry in the
  store, no drag, resize or close box, and it has to survive the store being
  emptied around it. It reuses the real `.b-window-*` classes so its tab and
  bevels cannot drift from every other window; only the R5-bold tab title and
  the static centred position are its own.
- `reboot()` clears windows, alerts and panels but **not** `fs` — a reboot keeps
  the disk. Relaunching the startup apps is left to the component
  (`launchStartupApps()`, the same call `Desktop` makes on a cold start),
  because `registry.ts` imports the store and the store must not import it
  back. After a factory reset it reads the list *after* the wipe, so the reset
  desktop boots on the default home Tracker rather than the old list. It
  also bumps `boots`, which `Desktop` keys `DesktopIcons` on, so a dragged icon
  goes back to the column after any reboot as it would after a reload.
- **Log Out is a fourth mode, `'logout'`, Pro only.** It quits every window
  the same way, and a refusing guard abandons it signed in. Once the last
  window has gone, `Shutdown.tsx` saves (`saveBeforeSignOut`, every pending
  write flushed), ends the session (`endSession`) and the page reloads. If the
  save fails -- the network, a conflict, a session already over -- it asks:
  *Stay Logged In* boots the desktop again, *Log Out Anyway* leaves without
  those edits. Refusing outright would protect edits that can no longer be
  saved, and leave a session open on a machine someone is walking away from.
  The menu item exists only when `canSignOut()`, never in the desktop
  edition.
- **Factory Reset is a third mode, `'reset'`**: Restart with the wipe at the
  bottom. It always confirms, even on an empty desktop, with one alert naming
  everything lost; it quits every window exactly as Restart does, and only
  once the last one has gone does `Shutdown.tsx` await `factoryReset()` and
  boot. So a window whose guard refuses abandons the reset with *nothing*
  wiped — wiping first would leave StyledEdit editing a file that no longer
  exists and a package window running with no payload behind it. Only Shut
  Down parks: Restart and Reset reach `'down'` too, but keep their own title
  and a status line for the beat before they boot.

## BASIC graphics and the screen window

The BASIC editor and the program's screen are **two windows**. `apps/Basic.tsx`
holds the listing and nothing else; `apps/BasicScreen.tsx` is the program's
whole output, text and pixels together, the way QBasic's output screen was a
separate thing from its editor.

- **There is one output, and it is the screen.** The interpreter writes every
  PRINT into the screen's text layer, and the editor has no console pane.
  Errors and `Break` go to the screen too — the status line under the listing
  says which row failed, not what went wrong.
- **The screen window opens with the editor and closes with it.** It is not
  waited for: a program that only prints has as much to show as one that
  draws. It stays closable, and `host.show()` — called when a program starts
  drawing and on every SCREEN mode change — brings back one the user closed by
  hand, as does *Run -> Show screen*. Everything but that menu item reopens it
  *without* focusing it, or a mode change halfway through a run would take the
  caret out of the listing.
- **INPUT is typed on the screen, and the window that collects the keys owns
  the echo.** The screen window buffers the line in a ref, draws it at the
  cursor the prompt left behind with an underscore for a caret, and hands the
  finished line to `session.submitInput`; `resumeInput` therefore writes only
  the newline that ends it, or the answer would appear twice. The line is
  capped to its own row: a wrap at the foot of the screen scrolls the text
  under it and would leave the anchor pointing at the wrong row. The cap is on
  the *write*, not only on what may be typed — `write` wraps after filling the
  last cell, so a prompt that ended in the final column or two leaves no room
  for even the caret and the echo has to clamp itself.
- **Questions are counted, not watched for.** The screen window takes its
  anchor from `session.inputGeneration`, bumped by `beginInput()` in the
  editor's `pump` — the one place that sees a slice end on `awaiting-input`.
  Watching `status` instead looks right and fails on the second question:
  the editor mirrors its React state into the session, and answering an INPUT
  that leads straight back to another (`guess.bas`, INPUT then GOTO) takes
  that state awaiting-input -> running -> awaiting-input inside one event,
  which React coalesces into no change at all. `beginInput` sets `status`
  itself for the same reason.
- **Run does not clear the screen.** QBasic did not either — that is what CLS
  is for, and every listing that wants a clean screen says so on its first
  line.
- **F5 runs and Esc breaks, but only Esc is window-local.** The editor handles
  both on its app root, so they fire from anywhere in the listing. The screen
  window handles F5 as well — pressed there it would otherwise reload the tab
  and take the desktop with it — and reaches the editor's controls through
  `session.run` / `session.stop`, mutable fields the editor installs in an
  effect. Esc is deliberately *not* stolen there: `inkeyFor` reports it as
  `CHR$(27)` and listings that quit on Escape need to see it. To stop such a
  program, press Esc in the editor window.
- **The two windows meet in `lib/basic/session.ts`**, a module-level Map keyed
  by the editor's window id — the same reasoning as `lib/closeGuards`. What
  passes between them is a `Screen` mutated thousands of times a second, a
  keyboard queue, and the three functions the editor installs — `run`, `stop`
  and `submitInput`; a Zustand store would mean a store write per pixel.
  `createSession` runs during render but the teardown is an effect, so the
  effect must `attachSession` on the way in — React runs mount/cleanup/mount in
  development, and the throwaway pass's cleanup would otherwise unregister a
  session nothing creates again.
- **The screen never re-renders React.** The interpreter mutates `Screen` and
  bumps `version`; the window polls it on `requestAnimationFrame` and blits
  only when it moved. Same rule as window drags and the Claude token stream.

`lib/basic/screen.ts` is pure data — no canvas, no DOM — which is what lets the
whole graphics layer be tested under jsdom.

- **Colours are attribute indices, never RGB.** That is what makes PALETTE work
  (remapping an attribute recolours every pixel already drawn with it) and what
  lets POINT return the number the program passed to PSET.
- **Text is a second layer over the pixels, not written into them.** Hardware
  wrote glyphs straight to video memory, so a line drawn through text erased
  it. Here it does not. The trade buys exact LOCATE, exact scrolling, and text
  PAINT cannot flood through; a cell never written stays transparent, which is
  why the char code `0` means "empty" and a printed space does not.
- **Aspect is one formula, `pixelAspect(displayW, displayH)`.** The window
  stretches by it and CIRCLE's default aspect ratio is its reciprocal, so a
  circle comes out round in every mode without a per-mode constant.
- **The screen window sizes its canvas in JavaScript**, not with `aspect-ratio`.
  The ratio wanted is not the bitmap's — a 320x200 screen must be shown 320x240
  — and CSS cannot letterbox against both axes without the used width
  collapsing to the canvas's intrinsic size. Measure the stage's *content* box:
  `clientWidth` counts its padding, and flex then quietly shrinks the frame
  back, distorting the picture by exactly that much.
- **GET/PUT keep sprites beside the array, not packed into it.** The array gets
  the two header words a listing might read; the packed pixel body is the one
  thing not reproduced, so GET-then-PUT is exact and poking at the bytes is not
  supported.
- **PAINT is a scanline fill with an explicit stack.** The recursive version
  blows the JS stack about a third of the way across a 640x480 screen, which a
  program filling its background does on the first statement.
- `font.ts` is an original 8x8 face, like the icons. Modes with taller cells
  (8x14 in SCREEN 9, 8x16 in SCREEN 0/11/12) letterbox it rather than switching
  to a second face, so text there is airier than a real VGA drew it while still
  landing on the exact cell LOCATE names.

Implemented: SCREEN 0/1/2/7/8/9/11/12/13, PSET, PRESET, LINE (incl. STEP, B,
BF, style masks), CIRCLE (incl. arcs, pie slices, aspect), PAINT, DRAW, COLOR,
LOCATE, CLS 0/1/2, VIEW, VIEW PRINT, WINDOW, PALETTE, PALETTE USING, GET, PUT,
WIDTH, POINT, PMAP, CSRLIN, POS, SCREEN(), TAB, SPC, INKEY$, SLEEP.

Not implemented, deliberately: `DRAW "X"` (needs `VARPTR$`, and there is no
memory model to fake); PAINT's string tile patterns; video pages; SCREEN 3/4/10
(Hercules and mono EGA). BEEP, SOUND and PLAY parse and run so a listing is not
stopped by them, but nothing is heard.

`GORILLA.BAS` is the target `tests/gorilla.test.ts` measures against, and it
still does not compile. The graphics it needs are all here now; what is left is
language, not drawing — user-defined `TYPE`s first, then `DEFINT`, `STATIC`,
`ON ERROR`, `DEF SEG`/`PEEK`/`POKE` and `ERASE`.

### Adding an app

1. `src/apps/MyApp.tsx` exporting a component that takes `AppProps`
   (`{ windowId, args }`), plus `src/apps/myapp.css` if it needs styles.
2. End the file with `registerApp({ id, name, component, icon, defaultW,
   defaultH, minW, minH })`. Add `singleton: true` to reuse one window,
   `hidden: true` to keep it out of the Deskbar menu, `category: 'game'` to
   list it with the games rather than the applications.
3. Add `import './MyApp'` to `src/apps/index.ts`.
4. Draw an icon in `lib/icons.tsx` on the same 32-unit grid.

The window chrome, focus, drag, resize and menu bar all come for free — an app
renders only its own content into `.b-window-content`. If it holds unsaved
state, add a `useCloseGuard`.

Adding an app to `src/store/fs.ts`'s `seed()` as an `app()` node is what puts it
in Tracker and in `ls /boot/apps`; `tests/shell.test.tsx` walks that folder.

## Bean Challenge

A tile puzzle in the spirit of *Chip's Challenge*: collect the beans, open the
socket, reach the exit before the clock runs out. Thirty levels in
`lib/beanchallenge/levels.ts`, and the folder is laid out so a **level editor**
can be added later without moving anything.

- **The rules are pure data with no DOM**, like `lib/basic/screen.ts`.
  `step(game, input)` advances one tick and returns a new `Game`; the only timer
  in the game is the interval in `apps/BeanChallenge.tsx`. Same division as Shut
  Down and the theme curtain — the store is synchronous, the view paces it.
- **`startLevel` takes a `Level`, never an index.** That one signature is what
  will let an editor playtest a board it has not saved.
- **Randomness is a seeded PRNG carried in `Game`**, not `Math.random`. Walkers
  and random force floors are therefore reproducible, which is the whole basis
  of the solution test below.
- **A tick is 100 ms; the player moves on odd ticks and monsters on even ones**,
  so both run at five squares a second and one recorded move is two ticks.
- **React never re-renders per tick.** The live `Game` sits in a ref, the
  interval advances it, and a `requestAnimationFrame` loop blits when `version`
  moves. Only the panel's handful of numbers are mirrored into state. The
  player's square is written straight onto the canvas element's dataset — it
  changes nothing visible in the chrome, and it is the only way a jsdom test can
  see the board at all.
- **Every level ends `#.#############` over `#...........SE#`.** The socket has
  to sit in the one square before the exit, at the end of a corridor with a
  single mouth. Anything else lets the player drop into the bottom row past the
  socket and walk out with the beans still on the floor — which is exactly what
  a solver did to eight of these on its first run.
- **Every level carries a recorded `solution`, and the suite replays all thirty.**
  A rule change that makes one unwinnable fails in CI rather than in front of
  someone on level 24. Most were found by a breadth-first search over `step`;
  the walker level needed a greedy rollout, because a walker's turn depends on
  the whole history of the seed and states that look alike are not.
- **A block a level never has to move is scenery, and reads as a puzzle.** The
  five block levels — 2, 4, 6, 8 and 10 — were each checked by freezing one
  block into a wall and re-running the search: if the level is still winnable,
  that block was decoration and the gate it stood in has a way around it. Every
  block in those five is load-bearing, and `tests/beanchallenge.test.ts` keeps
  the cheap half of the check by asserting the recorded run leaves none of them
  on its starting square. `firewalk` and `block-party` still carry blocks that
  fail this and are the obvious next levels to rework.
- **Ice and blocks barely interact, and the levels are drawn accordingly.** A
  block cannot be pushed while sliding, and sliding into one reverses you
  without moving you, so a block on ice is only ever a bounce — never a way to
  stop where you choose. `cold-comfort` and `skate-park` therefore gate their
  slides with blocks standing on solid floor rather than trying to build a
  puzzle out of the pair.
- **`parseLevel` and `formatLevel` are exact inverses**, and `validateLevel` is
  a function rather than a pile of assertions. Both exist for the editor: one is
  how it will save, the other is the warning list it will show while you draw.
  The suite is simply their first caller.
- **Force floors must never form a closed loop, and ice must never form a ring.**
  There is no override move, so a player who enters one never gets a turn back
  and the level becomes unwinnable. `slip-road` is a spiral for this reason.
- Deliberate simplifications, all so the board stays readable: monsters treat
  water and fire as walls rather than dying in them (a bug that read water as
  floor would drown on the first tick and empty the level), only the player
  presses buttons, and blocks do not slide on ice or force floors.

### Adding a level

Append one object to `LEVELS` with a fresh `id`, a `map`, and a `solution` you
have actually played. `id` is what progress is keyed by, so inserting or
reordering levels never disturbs a save. The legend is one table in `tiles.ts`
and both lookup directions are derived from it — add a tile there and the map
character, the palette label and the round-trip all follow.

## Draw

A vector illustration app in the shape of **CorelDRAW**: a toolbox down the left
edge, a fixed-width property panel on the right, a status line naming the
selection, and a page that is a *drawing* rather than a bitmap. Documents are
real `.svg` files in `/boot/home/drawings`.

`lib/draw/` is pure data with no DOM, like `lib/basic/screen.ts` and
`lib/beanchallenge/engine.ts` — which is what puts the entire geometry and file
layer inside the jsdom suite. `types.ts` is the model, `geom.ts` the
measurement and transforms, `ops.ts` every mutation as `(doc, …) => DrawDoc`,
and `svg.ts` the two directions of the file format.

- **The canvas is a live SVG DOM, not a `<canvas>`.** Objects are
  React-rendered `<svg>` children, so saving is serialising the same tree that
  is on screen and there is no second representation to drift. It also means
  **there is no hit-testing code in the app at all**: handles, path nodes and
  bezier grips are real elements carrying `data-handle` / `data-node`, and
  `pointerdown` plus `.closest()` does the whole job. That is the one part of a
  drawing program jsdom can actually test.
- **Rect and ellipse are not paths.** A rectangle has to save as `<rect>` or
  the file is unreadable to anything else and the round trip dies on the first
  save. The node tool therefore cannot touch one, and the answer is
  CorelDRAW's own: *Object → Convert to curves* (`toPath`), which is `Alt+Q`
  and is where an editable path comes from.
- **The toolbox glyphs are drawn, not typed.** They were single characters
  once, and `◇` for the node tool sat between `▭` and `◯` and read as *draw a
  diamond*: it got picked, dragged, and did nothing, because it edits the nodes
  of a curve that already exists. No character in the font says "a curve with
  nodes on it", so `ToolGlyph` draws all seven on a 16-unit grid in
  `currentColor` — original artwork, like `lib/icons.tsx`, and one copy for
  both themes. The tool is labelled **Node** rather than Shape for the same
  reason: "Shape", listed above Rectangle and Ellipse, reads as a third one.
- **The overlay belongs to the selection, and a press on it is a press on
  that shape.** It paints *over* the artwork, and the node tool's `.draw-seg`
  stripes are ten pixels wide and lie along the curve, carrying no `data-id`
  — so a press on one once fell through to "clicked the background" and
  drop the selection. Clicking your own curve made every node vanish, and
  because a double-click begins with that same press, *inserting* a node was
  impossible: `onDoubleClick` found nothing selected left to split. The suite
  was green throughout, because jsdom's `fireEvent.doubleClick` fires no
  `pointerdown` of its own and the test never pressed first. Any test about a
  double-click here has to press, then double-click. Drive the browser.
- **A tool that cannot act still has to answer.** The node tool on a rect, an
  ellipse or a line of text drew *nothing whatever* — the selection handles are
  hidden under it and there are no nodes to put in their place — so the tool
  looked broken rather than inapplicable. It now leaves the marching-ants
  outline up (`SelectionOutline`, shared with `SelectionHandles` so the two
  cannot drift), the status line names the way out, and a double-click takes
  it: `toPath`, which is what a double-click with CorelDRAW's shape tool does
  too.
- **The node tool needs a *selected node*, and had none.** Clicking a node only
  ever started a drag, so the Object menu had nothing to act on and guessed:
  *Delete node* took `nodes.length - 1` and *Smooth node* took `0`, whatever
  you had clicked. `selectedNode` is now state beside `selected`, cleared
  whenever the shape or the tool changes, set by the `pointerdown` that starts
  a node drag, and read by the menu, the Delete key and the status line. The
  chosen node is drawn larger and ringed in `--mark` — the fill already means
  smooth-or-cusp and could not carry a second meaning.
- **`setNodeSmooth` on a corner has to invent the handles.** A corner node has
  none — every node of a polygon, a converted rectangle, any corner the curve
  tool drew — and the old version set the flag and stopped: the path did not move,
  no grip appeared, and there was no way anywhere in the app to turn a straight
  line into a curve, which is the one thing the node tool is for. It now takes
  its tangent from the line between its two neighbours, a third of the way to
  each. An endpoint of an open path has one neighbour and gets only the handle
  it uses — as an explicit zero, because `-ux * 0` is `-0` and would be written
  into the file as `-0`.
- **An op that refuses hands back the same shape, and the caller has to look.**
  `insertNode` on the last node of an open path has no segment to split and
  `deleteNode` at the minimum node count has nothing it may remove, so both
  return the *very same* `PathShape`. `replaceShape` still builds a new
  document around it, and a new object is what `commit` reads as an edit -- so
  a refusal cost an undo step that changed nothing, and `editNode`'s `after`
  then moved the selection to a node the op never made. `editNode` compares the
  result by identity and returns early, and the menu items are disabled by
  *asking the op* (`nodeOpApplies`) rather than by re-stating its boundary
  here, which is how the two would come to disagree. The Delete key has no
  disabled state to stop it, so it is the live route into a boundary and the
  one the tests drive.
- **Making a node a cusp keeps its handles.** That is what a cusp *is*: two
  handles that no longer mirror each other. A test asserting the curve goes
  straight again is asserting the wrong thing; *Corner node* (`cornerNode`) is
  the one that takes them away. The panel's **Node** box has all of these.
- **A click on a node must not move it**, nor push an undo step, and a drag
  moves it by how far the pointer *went*: the press is rarely on its exact
  middle.
- **Text is typed on the page, not only in the panel.** Editing through the
  side panel's field was the whole of it for a long time, and the two gestures
  a person reaches for did nothing useful: double-clicking the words was
  ignored, and picking the text tool and clicking them dropped a *second*
  "Text" on top -- which is what "I cannot edit the text" looks like from the
  outside. Both now open an editor where the words sit, and placing new text
  opens one over the placeholder so it can be typed over. The panel's field
  stays; this is the way that does not have to be found first.
- **The editor is an `<input>` in a `<foreignObject>`.** Its box and its font
  size are in *document* units, so the viewBox does the zoom arithmetic and
  there is no screen-space maths to get wrong -- `toDocPoint`'s reasoning. The
  box is measured from the *draft*, or the field stops growing as you type, and
  the shape underneath is `visibility: hidden` so the line is not drawn twice.
  Creating one needs `e.preventDefault()` on the `pointerdown`: without it the
  browser's own mousedown action moves focus to the body *after* the handler
  has mounted and focused the editor, and the object opens for typing and is
  blurred in the same breath. That is the Terminal's click-to-focus rule, and
  jsdom does not implement the default blur, so only a browser shows it.
- **An edit is held as a draft and committed once.** `commit` takes an optional
  coalesce key, and consecutive edits carrying the same one replace the last
  history entry rather than pushing another: typing a label is one change to
  the person doing it, and it used to cost an undo step per keystroke, so
  undoing a word meant pressing Alt+Z once per letter. `undo`, `redo` and
  `adopt` clear the key, or a later edit merges into an entry it has nothing to
  do with. Emptying a line of text deletes the object -- a text shape with no
  text has no width, cannot be clicked and cannot be seen.
- **The faces are real stacks, never `var(--font-plain)`.** `toSVG` writes the
  family into the file verbatim, and a CSS variable there resolves to nothing
  outside this page, so every drawing saved with one opened elsewhere in the
  reader's default face. `FONTS` holds three stacks and the sans one is the
  desktop's own, so nothing changed on screen. Size and face are remembered for
  the next text placed, the bargain `corner` strikes for rectangles.
- **A line is a two-node path, not a shape of its own.** The line tool reuses
  the `draw` drag the rect and ellipse tools use, and commits an open path with
  two corner nodes -- so `<line>` round-trips through the same emitter,
  `parseSVG` already reads one back, and the node tool can bend it without
  anything being converted first. Its length is tested with `Math.hypot`, never
  the box: a horizontal line is zero units tall and a vertical one zero wide,
  so the `w < 2 || h < 2` guard the box tools share would silently discard
  exactly the two lines people draw most. Its ends snap, `snap` being a field
  on the gesture rather than a reading of `tool`, because the gesture's
  `pointermove` closure does not see the tool.
- **An unfilled path is grabbed along its stroke, not inside it.** It encloses
  no area -- a line encloses none at all -- so `Hitbox`'s filled copy catches
  nothing and the only target was the stroke itself, one document unit wide by
  default. It now lays a `HIT_WIDTH` transparent stroke over the same curve. A
  line is born `fill: null` for both reasons: it has no interior to fill, and
  that is what puts the hitbox under it.
- **The curve tool draws corners and bends both** (it was *Polyline*, which
  could only do the first, so the app had no way to *draw* a curve). A click is
  a corner; a press that is dragged pulls a pair of mirrored handles out of the
  node it just placed (`pulling`). Clicking the first point closes, Enter or a
  double-click finishes, Backspace and Undo take a point back, and picking
  another tool finishes the line rather than dropping it. A path left open is
  born `fill: null`, freehand included: it encloses nothing.
- **It snaps, and that is where its endings live.** `anchorPoints` offers every
  path's node anchors and every other shape's corners and centre, rotated to
  where they are *drawn*; `nearestAnchor` takes the nearest within
  `SNAP_PX / zoom`, anchors first so a node beats a corner lying on top of it.
  The points already clicked are offered ahead of the document's, so the last
  click can land back on the first. The same same-point test keeps a
  double-click's own first press from leaving a duplicate node, and jsdom's
  `doubleClick` fires no `pointerdown`, so only a browser shows that one.
- **A freehand stroke is fitted, never stored** (`lib/draw/fit.ts`, Schneider's
  algorithm). One node per pointer event made a hand-drawn wave 121 cusps that
  no tool could edit; it is now four smooth nodes. Sharp turns stay corners and
  straight runs stay lines. `fitLoop` closes one, and splits a petal that
  a single cubic could draw, which would otherwise merge into one node and vanish. The tolerance is screen pixels over the zoom.
- **The node tool works on `nodePath`, the path with its rotation baked in.**
  `rotation` turns about the centre of the shape's own box, so moving one node
  moves the centre and swings the rest, and the nodes used to be drawn where
  they are stored, nowhere near the turned shape. Every node op takes
  `nodePath`; merely selecting commits nothing.
- **`edited(shape, gesture)` is the one answer to what a drag has made so far.**
  The preview, the overlay and the commit all call it, so they cannot disagree.
  `layHandles` / `layNodes` write the overlay from it, mid-drag. React compares
  props and not the DOM, so an attribute a gesture wrote stays unless the
  commit changes that prop: `finish` therefore flushes a last frame, and
  Escape goes through `abandon`, which writes the old values back.
- **A drag starts after `DRAG_PX`.** Below it nothing is committed, so neither a
  click nor the presses inside a double-click can edit.
- **Dragging the curve itself bends it** (`bendSegment`), a straight segment
  included, and a double-click inserts a node *where it landed* (`nearestT`).
- **Path `bounds` are the curve's own extrema, not the control hull**, which put
  the selection box and the rotation centre well off the drawing. A handle may
  therefore lie off the page: `.draw-surface` is `overflow: visible`, which
  shows those to the right and below. Above and to the left the stage cannot
  scroll, so they are clipped; the curve itself can still be dragged.
- **A path rotated about some other point keeps its rotation on open**, as the
  same turn about its own centre plus a move. Files from when the box was the
  hull all look like that, and baking them would leave a gradient unturned.
- **SVG cannot say "smooth", so `parsePathData` reads it off the geometry**: two
  opposite handles. Without it every reopened curve was all cusps.
- **The curve tool's rubber band outlives its own pointerup**, so its listeners
  are not a drag's and must not be unhooked like one: the band follows the
  pointer *between* clicks. They need every way off the window -- they drop
  themselves once the gesture is no longer a `poly`, `endCurve` detaches them,
  the unmount cleanup takes them through `gesture.current.detach`, and starting
  a second line detaches the first.
- **The status line is derived, not stored, and a drawing tool owns it.** Until
  the first click there is nothing about a selection worth showing, and the
  curve tool's several endings have to be written down somewhere. Pick and the
  node tool have no `status` in `TOOLS` and leave the bar to the selection,
  which is what they act on.
- **Geometry is baked; only rotation is a transform.** Moving a rect changes
  `x`/`y`. Rotation stays a `rotation` field emitted as `rotate(deg cx cy)`,
  because baking a rotation into a rect would force it to become a path. The
  parser recognises exactly that one form and restores the field, which is what
  keeps a rotated rect a rect through a save/open cycle.
- **`toSVG` and `parseSVG` are exact inverses**, the same contract
  `formatLevel`/`parseLevel` hold in `lib/beanchallenge/level.ts`. `toSVG` is a
  hand-rolled string emitter rather than `XMLSerializer` so element and
  attribute order are deterministic; every number goes through one 3-decimal
  formatter so a save is byte-stable.
- **A rectangle's `rx` is a corner radius, not a second shape.** The panel
  offers *Corners → Radius* whenever a rect is selected or the rect tool is up,
  and remembers it for the next rectangle drawn. `scaleShape` scales it with
  the shape and `toPath` clamps it to half the shorter side, so a radius larger
  than the rect converts to a stadium rather than a tangled path.
- **A gradient is always relative to the shape's own box**
  (`objectBoundingBox`), never to the page. That is the entire reason it can be
  modelled at all: a box-relative gradient follows its shape through every
  move, resize and rotate for free, so nothing in `geom.ts` knows gradients
  exist. A `LinearGradient` is one angle plus stops; a `RadialGradient` is just
  stops. Strokes are colour-only.
- **`parseSVG` adopts a gradient only if it could write it back identically** —
  box-relative, unit-length, centred on its own axis, two or more opaque stops,
  no `gradientTransform` or `href`. Anything else keeps its `url(#id)` fill and
  its definition in the preamble: it still paints, it still saves, it just
  cannot be edited, and `lossy` says so. Refusing is what keeps the round trip
  exact rather than approximate. The spec's default `(0,0)->(1,0)` *is*
  accepted — it is the same ramp as our own `(0,0.5)->(1,0.5)`, and only the
  direction and the midpoint's projection along it matter.
- **Two gradient traps, both with tests.** Gradient vectors are emitted at
  **six** decimals, not three: the angle is rebuilt with `atan2` on the way
  back in, and at three decimals 37° returns as 37.02 and the drawing drifts a
  little on every save. And an adopted gradient is **removed from the
  preamble**, because it is re-emitted from the model — keeping both would
  stack another copy into the file on every save.
- **Gradient element ids are numbered by position** (`bw-grad-0`, `bw-grad-1`),
  not derived from the shape id, because shape ids are regenerated on every
  parse and `toSVG(parseSVG(s)) === s` has to hold. `gradientDefs` produces the
  `<defs>` markup and **both** `toSVG` and the live `<svg>` render that same
  string, so what is on screen and what is in the file cannot drift.
- **The property panel shows the selection, not the tool.** Selecting a shape
  puts its own fill, outline and corner radius in the panel; the tool keeps
  whatever was last chosen and hands it to the next shape drawn. The properties
  scroll, and Duplicate/Delete are pinned below them — they are actions, not
  properties, and must never scroll out of reach.
- **Nothing a file contains is ever dropped.** What the parser cannot model
  becomes a `foreign` shape holding its own markup, re-emitted verbatim in its
  original place in the paint order; `<defs>`/`<style>` are hoisted to
  `doc.preamble` and written back first, so a `url(#gradient)` fill still
  resolves and still saves. Every approximation is named in `doc.lossy`, and
  the app raises one alert from that list when the file opens. Foreign markup
  is rendered into the page, so `sanitize()` runs first — and it works on the
  **parsed element, not on its serialisation**: it walks the DOM the parser
  already built, drops what executes (`<script>`, `<iframe>`, a SMIL `<set
  attributeName="onload">`), removes every `on*` attribute, and holds URL
  attributes to a scheme allowlist (`https:`, `mailto:`, a raster `data:`;
  never `javascript:`, `vbscript:` or `data:image/svg+xml`). It also removes
  comments and processing instructions and turns CDATA into text: the HTML
  parser reads the result once more, and a `</style>` hidden in one of those
  let live markup out. Package icons go through it too, and drawings on the
  shared drive are other people's, so this is a boundary between users. A regex over
  markup has to re-implement the parser to know where a tag ends, and the
  one that used to live here only knew the literal string `javascript:`.
- **A live drag never re-renders.** Same rule as `useWindowGesture`: the
  gesture lives in a ref, a `requestAnimationFrame` writes one attribute, and
  React is touched once on `pointerup`. The rubber band is a single `<path>`
  the gesture mutates. For moving and resizing, the gesture writes `transform`
  on the very `<g data-id>` **React itself owns** — so an interfering render
  restores the correct value and the worst case is a visual jump, never a
  corrupted model. Do not mutate an attribute React does not also control.
- **Screen to document is arithmetic, never `getScreenCTM`.** The `<svg>` is
  sized `doc.width * zoom` over a viewBox of `doc.width`, so one CSS pixel is
  `1/zoom` document units and the scroll offset is already inside
  `getBoundingClientRect()`. jsdom has no `getScreenCTM`, no `getBBox`, no
  `createSVGPoint` and no `elementFromPoint`; under it the rect reads zeros at
  zoom 1, so `toDocPoint` degenerates to raw client coordinates and the tests
  drive the real gesture code with plain numbers. Do not "fix" this with a CTM.
- **Text bounds are estimated, not measured** (0.6 em per character), because
  `getBBox` does not exist under jsdom and a bounding box that depends on the
  environment is the same class of bug as trusting `offsetWidth`. Resizing text
  scales `fontSize` rather than a box, so the error never compounds.
- **`fitPage` runs inside `commit`, not at the call sites.** The page grows to
  hold whatever an edit put outside it, and doing that per call site is how
  move came to be missing it while draw and resize had it — a shape dragged
  past the right edge was clipped against a viewBox that never grew. It only
  grows right and down: the page origin is fixed at 0,0, so a shape dragged
  above or left of it is still clipped. A document arriving from disk goes
  through `adopt`, not `commit`, so opening a file never rewrites the page size
  it was saved with.
- **`dirty` is reference identity** — `doc !== savedDoc` — not a flag. Every op
  returns a new document, so undoing back past the save point clears the
  asterisk by itself. `savedDoc` is seeded with the initial doc, or an untitled
  drawing is born dirty and prompts on close. Undo is a 50-deep stack of
  snapshots in a ref; untouched shapes are shared by reference, so a snapshot
  costs an array.
- Selection is one object at a time, which is what the Arrange menu and the
  property panel are written against. Marquee and multiple selection are the
  obvious next step and nothing here is in their way.
- The drawing surface is **chrome, and is themed**: the page is `--document` on
  a `--panel-darken-2` pasteboard. Only the artwork keeps the user's own
  colours. This is the opposite of Terminal, Tetris and Bean Challenge, which
  are play surfaces with palettes of their own.

`.svg` opens in Draw from Tracker and from Terminal's `draw <file>`, the same
way `.bas` opens in BASIC. `lib/transfer.ts` grew `exportText(name, text, mime)`
so *File → Export SVG…* can hand the browser a drawing that is not on the disk;
`exportNode` is now just its filesystem-node caller.


## Packages

A user can install an application. A **package** is a zip named `.pkg` — R5's
own installer extension — holding a `manifest.json`, an entry script and an
optional icon; `apps/CoffeeShop.tsx` lists what is installed and installs
more — see **Coffee Shop**, below, for that app. `docs/packages.md` is the
format, written for whoever builds a store.

`lib/packages/` is pure data with no DOM, like `lib/draw/` and
`lib/basic/screen.ts`, which is what puts the format and the whole sandbox
protocol inside the jsdom suite.

- **`allow-scripts` without `allow-same-origin`, and never both.** The pair
  defeats the sandbox entirely: the guest reaches this origin and everything on
  it, including the sealed API key `lib/keystore.ts` is honest about not being
  able to hide from a script on the page. `allow-scripts` alone gives an
  *opaque* origin — the guest's storage is not ours and `parent.localStorage`
  throws. This one attribute is the whole security story. If a package seems to
  need same-origin, it needs a bridge verb instead.
- **The guest carries its own CSP** (`default-src 'none'; connect-src 'none'`).
  The sandbox stops a package *reading* BeanWeb's data; the CSP stops it
  *sending* what the `fs` permission lets it read. Isolation without it buys
  nothing against exfiltration. The top-level page has one directive,
  `frame-src` (below); the rest of a CSP for it
  is nginx config in `deploy/nginx/`, and `index.html`'s pre-paint theme
  script would need a nonce first.
- **Validate by `event.source`, never by origin.** An opaque origin posts
  `origin === "null"`, so every sandboxed frame looks alike and checking it
  proves nothing. Compare against the frame's own `contentWindow`. Replies go
  out with `'*'`, which is unavoidable and costs nothing, because the frame
  being posted to is one we built.
- **A frame's events never reach the page, so the window has to be told.** The
  shim (`lib/packages/guest/shim.js`, plain browser JavaScript imported with
  `?raw`) reports every press and the desktop's own keys. `SandboxHost` acts
  on them only for the frame that holds the focus, and replays a press as a
  `pointerdown` on the iframe element, which raises the window and closes open
  menus through the listeners already there. `desktopShortcut` is the one
  implementation of `Alt+W`/`Alt+Tab` for both routes. The keyboard follows
  the front window: `claimFocus` hands it to the frame when nothing else in
  the desktop is using it.
- **A drag switches frames' pointer events off** (`wm/dragging.ts`), because
  pointer capture alone does not hold them off a frame in another process.
  `useWindowGesture` captures as well, for another reason: without it the
  tab's double-click lands on the window and never zooms.
- **A package's menus are data, drawn by our `MenuBar`.** `lib/packages/menus.ts`
  caps and strips what arrives. `onSelect` stays in the guest, which binds the
  shortcuts too; the host only ever sends back an id.
- **Format 2 is a package that wears the desktop's clothes.** `document.ts`
  injects `tokens.css` and `widgets.css` themselves (`?raw`), then
  `guest/kit.css` and `guest/kit.js`, which is `bw.ui`. So **`widgets.css` is
  now also an interface**: renaming a `.b-*` class or a token breaks packages
  that are not in this repository. Format 1 gets none of it and stays light.
  Vitest empties stylesheets, `?raw` ones included, unless `css.include` in
  `vitest.config.ts` says otherwise.
- **A theme change is posted, never rendered.** Rebuilding `srcDoc` would
  reload the package and lose its work. `SandboxHost` watches the root's
  `data-theme` attribute rather than the setting, so frames change under the
  curtain with everything else.
- **`documents` grants a file by its being picked, never by its type.**
  `refuseDocument` in the bridge is asked by the panel and again of the path it
  returns; the grant is one exact path in a set that lives and dies with the
  window. The panel opens only for the front, focused window.
- **`frame-src 'none'` in `index.html` is part of the sandbox.** A frame may
  always navigate itself, and neither its `sandbox` nor its own CSP stops it
  taking data along in the URL -- after which the outside page *is* the frame's
  `contentWindow`, and `event.source` vouches for it. Packages are `srcdoc`,
  which `frame-src` does not cover.
- **WebRTC is closed by hashes in `script-src`, never `'unsafe-inline'`.** No
  directive covers it, and a frame inside the package's own has a constructor of
  its own. So `document.ts` lists the hash of every script, and `GUARD` starts
  each one by deleting the constructor. **A script let in without `GUARD` is a
  way out**, and so is `GUARD` saying `window` for `this`: the text can be
  replayed as a module that declares `function window(){}` (confirmed in
  Chrome). The hash is our own `sha256.ts`, as `crypto.subtle` is missing on
  plain http.
- **Host names are the last way out, and only a response header closes it.** A
  browser looks a name up before `frame-src` refuses it, so `location =
  'http://<data>.host'` leaks. `Connection-Allowlist` (`connections.ts`; Chrome
  and Edge 152+) stops that, and covers *the whole page*: a new outside link or
  API host has to be added there, in `docker/nginx.conf` and in every
  `deploy/nginx/` site, which is installed by hand. Other browsers ignore it, so
  never write that a package *cannot* send what it reads. Test one way out with
  the others open: this header hides a broken `GUARD`.
- **`setDirty` puts a close guard on the window, and *Don't save* never asks
  the package.** *Save* does, through `lib/packages/saveRequest.ts`, which
  gives up on silence but not while the user has a panel or an alert open. A
  hung package must not be able to hold up Shut Down.
- **The entry script is emitted inside `<body>`, last.** Without an explicit
  `<body>` the parser leaves every leading `<script>` in the head and a package
  whose first line touches `document.body` gets null. Found by running one in a
  real browser — jsdom never executes an iframe's scripts, so nothing in the
  suite can catch this class of bug. Drive the browser.
- **Every guest path is resolved with `resolvePath` and then checked for the
  package root prefix.** `resolvePath` already collapses `..` and clamps at
  `/`; re-implementing the traversal rules is how the two come to disagree.
- **A permission is consent and a gate, never the enforcement.** `fs` is one
  switch the bridge checks before it dispatches a verb, and the sentence in
  `PERMISSION_LABELS` is the whole of what the user was told before agreeing.
  It says *whether*, not *where* — the scope is the path check above, which
  refuses the same paths whatever the manifest claims. So a label has to
  describe the scope actually enforced, and an unknown entry is a warning that
  grants nothing rather than an error that installs nothing. The section in
  `docs/packages.md` is the reference, and adding one is three places.
- **The index and the payload live apart.** Manifests go to `localStorage`
  because `main.tsx` must register every installed app *before the first
  render* — a restored window resolves its app on the first pass or paints as
  empty chrome. The files go to IndexedDB: they are binary, the disk already
  shares the ~5 MB `localStorage` quota, and `store/fs.ts` swallows a quota
  failure silently. The icon is the one piece of payload kept in the index,
  because registration needs it synchronously.
- **One IndexedDB connection, memoised as a promise** -- `lib/keystore.ts`'s
  reasoning, plus one of its own: nothing closes a connection, and an open one
  blocks a version upgrade, so opening per operation would have left the first
  schema bump past 1 blocked by a dozen of this session's own connections.
  Memoise the *connection*, never the failure to get one: the store is
  imported by `tests/setup.ts` before a test file installs `fake-indexeddb`,
  and caching that first "no IndexedDB here" wedges every install in the run.
- **The registry is subscribable, and its snapshot array is cached.**
  `useSyncExternalStore` calls the getter every render, so building
  `[...apps.values()]` there never compares equal and spins into "Maximum
  update depth exceeded" — the `useShallow` failure again. Build it in
  `emit()`. The Deskbar's menu used to be memoised on a stable action and so
  was computed once per mount; an app installed afterwards could never appear
  in it, and `tests/packages-install.test.tsx` keeps that honest.
- **`readPackage` and `writePackage` are exact inverses and byte-stable**, the
  contract `toSVG`/`parseSVG` and `formatLevel`/`parseLevel` hold. Entry mtimes
  are pinned to a *locally constructed* 1980 date: fflate encodes the DOS
  timestamp with `getFullYear()`/`getHours()` and throws below 1980, so an
  epoch-0 mtime fails outright west of UTC and shifts the bytes by the
  machine's offset everywhere else.
- **A package's icon goes through `lib/draw/svg.ts`'s `sanitize()`.** It is
  markup from a stranger rendered into *this* page, which is the same problem
  foreign drawing markup poses and wants the same answer — a walk of the parsed
  DOM, not a regex. The guest's own `index.html` is deliberately *not*
  sanitised: it is alone on an opaque origin, so script it brings is script it
  could have written in its entry file anyway.
- **`installPackage` takes bytes, not a `File`.** That plus `PackageSource`'s
  two methods is the entire app-store seam: a store is a second source and
  nothing below it changes. Coffee Shop renders every non-browsable source
  from `listSources()` as its own *File* menu item even though `UploadSource`
  is the only one, or the seam is untested and will not fit when a second one
  arrives.
- **The payload is written before the package is recorded.** A browser that
  cannot store files installs nothing, rather than leaving a menu entry that
  opens an empty window for the life of the profile.
- Uninstalling closes windows with `requestClose` and abandons if a guard says
  no, as the shutdown sequence does. It leaves `/boot/home/packages/<id>/`
  alone and says so: the user's documents are not the app's to delete.
- Deliberately not done: signing (`publisher` is an unverified string), a
  `'blob'` fs node kind (so a `.pkg` never lives on the virtual disk — install
  reads from the host and unpacks), and any defence against a package merely
  wasting CPU in its own frame.

- **A package claiming a file type gets that one file, and nothing else near
  it.** Tracker launches it with the document as `args.path`; the bridge
  reports it from `ready` and allows exactly that path outside the package
  folder. The double-click is the consent, the same as choosing a file from a
  panel. It has to be named exactly — no relative route, no listing the
  directory it sits in, no deleting it. The field comes from the host: no verb
  a guest can send opens a window, so it cannot forge one.

### Adding a file type

`AppDef.extensions` claims one — `['.bas']` on BASIC, `['.svg']` on Draw, and
whatever an installed package declares. Tracker's open chain and Terminal's
`open` both route through `appForFile`, falling back to StyledEdit. Terminal's
`edit`/`basic`/`draw` verbs stay as they are: those name an application on
purpose and will create an empty file to open.

### pkgs/

`pkgs/` holds package *sources* and is not part of the app: nothing in `src/`
imports it and `pkgs/build.mjs` imports nothing from `src/`, so a package could
move to its own repository unchanged. That independence is the check that the
format is really a format, and `tests/pkgs.test.ts` runs the build and reads
the result back through Coffee Shop's own reader so it cannot quietly stop
being installable.

`pkgs/iconedit` is the worked example — a pixel editor in plain ES2020 with no
build step, using `bw.setMenus`, `bw.ui`, the file panels and the opened
document. All of them are format 2 and follow the theme, which
`tests/pkgs.test.ts` holds every directory here to.
A frame has no `allow-modals`,
so `prompt()` and `confirm()` are blocked: ask with `ui.prompt`, `ui.sheet` or
`bw.alert`. `connect-src 'none'` means a `fetch` never leaves.

`pkgs/wireup-cafe` (WireupCafe, a network planner) is the one whose rules are
unit-tested, and shows how: the part of its `main.js` between the
`engine` markers is pure, and `tests/wireupcafe.test.ts` cuts it out and runs
it. Keep the DOM and `bw` out of that half. `compile` is the only function in
it that decides what can reach what, so VLANs go there, with a higher `FORMAT`
so that an older copy refuses the file. `pkgs/README.md` has the model.

`node pkgs/build.mjs init <dir>` scaffolds a new one, and what it writes
**already builds, installs and runs** — a working package to change, not a
stub with holes. That is the only kind of scaffold that stays true: the suite
inits one, builds it and reads it back through Coffee Shop's own reader, so a
format change that breaks the starting point fails in CI. The templates are
strings in `pkgs/init.mjs` rather than a `template/` directory, because a
directory of templates inside `pkgs/` would itself be built by the bare
`build.mjs` and published by the Packages workflow. The default id is
`com.example.<dir>`, a placeholder that reads as one: the id is the install
key and is fixed for the life of the package. A build argument is a directory
in `pkgs/` *or a path to one anywhere*, and `--dist` redirects the output —
which is what keeps the test's scaffolding out of the artifact the workflow
uploads.

## Coffee Shop

The app store, and the only place a package is installed, removed or browsed
from. Browsing a catalogue and managing what is on the disk share one window,
because both install through one function that neither owns
(`installPackage`, bytes in).

- **One window, two panes**, the shape SoftwareValet used for the same two
  questions. A tab row (`.b-tabs`) switches between *Browse* —
  Coffee Shop's own catalogue: search, artwork, a summary before anything is
  downloaded, Install/Reinstall — and *Installed* — what is on the
  disk: list, detail pane with Publisher/Identifier/Documents/Access,
  Open/Remove. `view` picks which; there is one detail pane and one action
  row, reading whichever pane is active, rather than two of each. *Browse* is
  the one shown on launch — this is a store first, and what is already on the
  disk is a click away rather than the default.
- **A banner says what the window is** (`.coffeeshop-banner`): the Coffee
  Shop icon, the name, and one line naming it as BeanWeb's app store. The
  window tab carries the name alone, which tells someone who has never opened
  it nothing; the sentence under it is the only place the app says what it is
  for.
- **The two panes are drawn differently, because they answer different
  questions.** *Browse* is a shelf — a grid of cards (`.coffeeshop-grid` /
  `.coffeeshop-card`), each the package's *own* 48px icon over its name and
  publisher, with a yellow **Installed** badge on anything already on the
  disk — because artwork is all there is to go on before a package is yours.
  *Installed* is an inventory (`.coffeeshop-rows` / `.coffeeshop-row`): 32px
  icon, name, and one dim line of version, size and date, because by then the
  question is *which one*, not *what is it*. Both were one table of 16px
  glyphs once, which served neither. Every icon in both panes goes through
  `packageIcon`, never a generic glyph and never raw markup. `packageIcon`
  rewrites the root `<svg>` to `100%` of its box (turning fixed dimensions
  into a `viewBox` first), so a `width="128"` icon cannot spill out of a 32px
  desktop glyph or a 16px menu row wherever it is drawn.
- **The artwork is sized by its frame, not by the SVG.** `packageIcon` wraps
  a package's markup in a fixed-size span but cannot reach inside it, so a
  32-unit icon would paint 32px in a 48px card; the `-art` boxes stretch the
  svg to fill instead. A card's name is clamped to exactly two lines so the
  meta line under it stays on one baseline across the row.
- **`summary` and `description` are both optional and both shown, for
  different jobs.** `summary` is the one line that fits in the detail pane
  under **About**; `description` is the longer pitch under **Description**,
  capped at a few lines with its own scrollbar (`.coffeeshop-description`)
  rather than pushing the list out of the window, and the one field that
  keeps the line breaks it was written with (`white-space: pre-wrap`). Both
  panes render it the same way, from `PackageListing.description` in
  *Browse* and `PackageManifest.description` in *Installed* — the same split
  `iconSvg` already has between a listing and an installed package.
- **`apps/CoffeeShop.tsx` renders the *File* menu from `listSources()`**,
  filtered to the non-browsable ones — today just `UploadSource`, as
  *Install from This computer…*. A browsable source has no menu item, because
  `list()` alone is not a UI; it needs a pane, the way *Browse* is
  `coffeeShopSource`'s. `lib/packages/coffeeshop.ts` is that `PackageSource`;
  installing through either path calls the same `installPackage`, so the
  confirmation, the permission list and the size caps cannot drift between
  them. Installing from *File* switches to *Installed* and selects the
  result, the same way installing from *Browse* leaves it selected there.
- **`PackageListing` grew one field, `iconSvg`**, so the catalogue can show
  artwork before anything is installed. Untrusted the same way an installed
  package's icon is, so it is rendered only through `apps/packageApp.tsx`'s
  `packageIcon`, never inlined directly — one sanitiser for every SVG that
  reaches the desktop from outside it. *Installed* renders the same helper
  over `InstalledPackage.iconSvg`, so both panes' rows carry artwork.
- **Help → *About Packages* is the sandbox explained to the user**
  (`apps/PackageHelp.tsx`): `allow-scripts` without `allow-same-origin`,
  `connect-src 'none'`, what the `fs` grant does and does not reach, and the
  one document a file-type claim hands over — then links to `pkgs/` for
  working source and `docs/packages.md` for the format. A window rather than
  an alert, for About BeanWeb's reason: it is a page to read and it carries
  links, where an alert is a question. Hidden from the Deskbar and launched
  by id (`launchApp('packagehelp')`), never imported, so one app does not
  pull another's module in for a string. `docs/packages.md` stays the
  reference, but this window is the only version of it a user ever reads —
  when the enforcement moves, move both.
- **The backend is `coffeeshop/`**, a standalone Node service with its own
  `package.json`, `README.md` and `node --test` suite — liftable into its own
  repository unchanged, same as `pkgs/`. It scans a directory of `.pkg` files
  with `fflate` (the same zip reader `lib/packages/archive.ts` uses in the
  browser) and serves the result as JSON at `/api/coffeeshop`, re-scanning on
  an interval so a file dropped into the directory shows up without a
  restart. Read-only: there is no upload endpoint, and publishing a package is
  "put a `.pkg` file where it scans."
- **`/api/coffeeshop` is the mount point on purpose** — a same-origin path a
  reverse proxy drops straight behind, `deploy/nginx/` has the `location`
  block — so `lib/packages/coffeeshop.ts` fetches a relative URL and moving
  from a locally-run backend to a production one behind nginx is a
  deployment change, not a code change. In dev, `vite.config.ts`'s
  `server.proxy` stands in for nginx, forwarding the same path to
  `coffeeshop/`'s default port; `coffeeshop/README.md` has both sides of it.
- Signing is still the one thing missing before a store is trustworthy, same
  as `docs/packages.md` has always said: `publisher` is exactly as
  unverified a string here as it is in an uploaded `.pkg`.

## Design system

Greys are **derived, not picked**. R5 computes every shade from the panel colour
(216,216,216) via `tint_color()`:

```text
tint <  1.0 -> 255 - (255 - c) * tint    (lighten)
tint >= 1.0 -> c * (2 - tint)            (darken)
```

`styles/tokens.css` has the resulting ramp with the real `B_*_TINT` constants in
comments. Use `var(--panel-darken-2)` etc.; do not hardcode a hex grey.

Bevels are inset `box-shadow`s, never borders — they cost nothing to composite
and do not affect layout. Every edge is `var(--hairline)` thick, which shrinks
from `1px` to `0.5px`/`0.34px` as `min-resolution` rises so widgets stay exactly
one *device* pixel crisp instead of getting fat and soft on retina. Reach for
`.bevel-raised` / `.bevel-sunken` before writing new shadow stacks.

Fixed values worth knowing (light): tab yellow `#ffc900`
(`B_WINDOW_TAB_COLOR`), keyboard focus `#0000e5`, desktop `#336698`, plain font
12px/15px.

CSS class names are prefixed `b-` and named after the BeOS class they imitate
(`b-menubar`, `b-statusbar`, `b-textcontrol`). Per-app CSS sits next to the app
in a lowercase file (`tracker.css`) and uses the app's own prefix.

### Dark mode

`tokens.css` holds two palettes, switched by `data-theme` on the **root
element**. Everything above them — metrics, the `--z-*` ladder, and
`--desktop-light`/`--desktop-dark` — is theme-invariant.

- **The attribute goes on `documentElement`, never on `.b-desktop`.** Menus
  render through a portal into `document.body`, so an attribute set on the
  desktop div would leave every open menu on the old palette. `lib/theme.ts` is
  the only thing that writes it, and it also updates the `theme-color` meta.
- **Dark is `tint_color()` from a base of 110 for the darken arm only.** The
  lighten arm is anchored to white, so from 110 it returns `#ffffff` for
  `--panel-lighten-max` — a 145-step jump where light mode takes 39, and a
  pure-white hairline on mid-grey reads as glare, not as a bevel. The dark
  lighten values mirror light mode's *proportional* steps upward instead. Both
  deviations are commented at the point of use.
- **The panel ramp means *bevel*. Text has its own tokens.** `--panel-text`,
  `-dim`, `-faint`, `-disabled` and `--mark`. The ramp used to double as a text
  ramp, which inverts in dark mode: disabled text has to come out *lighter* than
  the panel, not darker. Never write `color: var(--panel-darken-*)` again, and
  never a bare `#000`/`#fff`. Both light ladders are the exact values those
  sites rendered before, so the swap changed nothing in light mode.
- **Dark cannot reach light's contrast range**, and should not try. A `#6e6e6e`
  panel gives primary text a ratio of 4.6 against light mode's 14.7. The three
  levels are chosen so each one's *ratio* matches its light counterpart; check
  with a contrast calculation rather than by eye before adding a fourth.
- **Terminal, the BASIC screen, Tetris and Bean Challenge
  are deliberately not themed.** They are screens and games, not chrome —
  emulated CGA/VGA attributes, a phosphor palette, tetromino colours, a tile
  set. So is `lib/icons.tsx`: R5 icons were full-colour artwork, and a page icon
  is white paper on any desktop.
- **The four scrollbar arrows are `data:` URIs.** `var()` cannot be interpolated
  inside `url()`, so the dark theme re-declares those four `background-image`
  rules. Note that a Chrome using overlay scrollbars ignores
  `::-webkit-scrollbar` entirely, so the arrows may not render at all — that is
  the environment, not the rule.
- **`index.html` stamps the root before the first paint.** A small inline script
  reads `beanweb.settings.v1` so a persisted dark theme does not flash light
  while React boots. It is the only place the storage key is duplicated.
- **The curtain is view-paced, the store is not.** `store/settings.ts` flips
  `theme` synchronously and touches no DOM; `shell/ThemeCurtain.tsx` owns the
  timers, drops an opaque panel, repaints underneath it, and lifts. Same
  division as Shut Down. The timing is `setTimeout`, **not `animationend`** —
  jsdom never fires CSS animation events, and on the clock the whole sequence
  steps under `vi.useFakeTimers()`. It portals into `document.body`, because
  `.b-desktop` sets `isolation: isolate` and a menu portalled to the body would
  otherwise paint straight over a curtain rendered inside it. Reduced motion
  skips the curtain and swaps the palette outright.
- **Every store reads and writes through `kv` in `lib/storage.ts`, never
  `localStorage` directly** -- that is what sends a Pro user's records to the
  server. A debounced store also registers its pending write with
  `registerPendingWriter`, or Log Out's flush cannot see it.
- A new persisted setting must be added to `tests/setup.ts`'s reset literal, or
  it leaks between tests, and to `DEFAULTS` in `store/settings.ts`, or it will
  not compile — which is what puts it in the factory reset. Besides the theme, clock, model and key, the record
  holds `trackerView` (icon or list, one choice for every Tracker window,
  which reads it rather than keeping a copy), `pinned` (see the desktop
  icon column under Conventions) and `startup` (see *Launch at Startup*,
  beside it).

## Pro edition

`vite --mode pro` builds BeanWeb for a company: people sign in,
users and groups live in Postgres behind `proserver/`, each user's desktop
roams between browsers, and policies decide which apps they see. The
longer aim is a kiosk for running a small company's internal apps, with or
without accounts. `proserver/README.md` is the server's reference;
`deploy/README.md` has the hosts; `docs/pro.md` is the guide for setting
it up in an office, and has to change when the policy rules or sign-in
options do.

- **The mode is the only switch.** `vite.config.ts` picks the entry by
  `mode`, and `lib/edition.ts` reads `import.meta.env.MODE` -- not an env
  file that could be left out of a commit and build Pro thinking it was the
  desktop.
- **Two entry files, never an `if`.** `index.html` names `src/main.tsx`; under
  `--mode pro`, the `beanweb-edition` plugin in `vite.config.ts` rewrites it to
  `src/pro/main.tsx` (`order: 'pre'`, or Vite has already bundled the tag).
  Nothing outside `src/pro/` imports from it, so the desktop bundle carries
  no Pro code by construction, and CI (the `ci` task in `mise.toml`) greps
  `dist/` for `/api/pro` to
  keep it that way. `lib/edition.ts`'s `isPro` is for wording, never for
  choosing what to import.
- **One page load is one user.** Every store reads its record when its module
  is evaluated, so `pro/main.tsx` asks who is signed in, fetches *all* their
  records, installs the backends, and only then `await import('../boot')`.
  Signing out reloads the page. Do not try to swap users in place: a dozen
  module singletons would each need emptying, and missing one shows the next
  person the last one's files. `pro/main.tsx` may statically import only
  modules that read no record -- `lib/storage`, `lib/policy`, `lib/session`.
- **The seam is under the stores, not in place of them.** `kv` is
  synchronous; the Pro backend (`pro/serverBackend.ts`) is an in-memory map
  hydrated before boot that writes back behind `set`. The filesystem's
  synchronous callers never learned anything changed. Package payloads are
  already async and swap through `setPayloadBackend`.
- **Every record carries its version, and a stale write is refused (409).**
  Two tabs each writing the whole disk is otherwise last-write-wins, silently.
  On a conflict that record stops being written for the life of the page and
  one alert says to reload -- losing this tab's newest edits is bad, quietly
  destroying the other session's is worse. A refusal that cannot change (401
  session over, 403, 413 quota) stops the same way, with one alert per cause;
  only a failure that can pass (network, 5xx) is retried. `flush()` rejects
  while anything is unsaved. Never use `fetch(…, { keepalive })` for this: its
  body limit is 64 KiB and the disk is one record.
- **The stores debounce before the backend does**, so for 250 ms an edit is
  in a store's timer and the backend knows nothing of it. `beforeunload` calls
  `writePendingNow()` *before* asking `dirty()`, and a hidden tab flushes
  through `kv.flush()`, never the backend's alone -- otherwise the last edit
  before closing the tab is lost without the browser's "leave site?".
- **A policy is presentation; the server is enforcement.** `appAllowed` is
  checked once, in `registerApp`, so an app a policy leaves out simply does
  not exist, and the Be menu, desktop icons, Tracker's `/boot/apps`, startup
  and `appForFile` need no checks of their own. Hidden helper apps are always
  allowed (the BASIC screen follows BASIC). A package registers the same way,
  so a policy with an app *list* hides user-installed packages unless their
  ids are on it. But every app is code already in
  the page; what has to hold -- a user reaching only their own rows, no
  payload without `allowInstall`, no write from a non-persisting session,
  the right capability on every admin route -- is checked in `proserver/`.
- **Claude is never offered in Pro** (`PRO_EXCLUDED_APPS` in `pro/api.ts`).
  The sealed key is one browser's and cannot roam, and a key in the browser on
  a public host is what the Claude section below rules out. It comes back
  with a server-side proxy holding an org key.
- **Sign-in is modular on both sides, by *kind*.** The server's
  `auth/index.mjs` maps a provider kind to a module (`oidc` for Okta, Entra,
  Google, Keycloak; `local` for names and passwords in Postgres; `anonymous` for a kiosk guest); the client's
  `pro/authKinds.tsx` maps a provider's `kind` -- `redirect`, `credentials`,
  `auto` -- to what the login screen shows. A new provider of an existing kind
  is configuration only. OIDC goes through `openid-client` (PKCE, state,
  nonce); never hand-roll it.
- **The session is an HttpOnly cookie scoped to `/api/pro`**, and only its
  hash is stored. CSRF is SameSite=Lax plus an exact `Origin` match on every
  non-GET request. `GET /session` answers `{ user: null }` with a 200 when
  nobody is signed in, so the login screen's first question logs no error.
- **A guest does not persist by default.** An anonymous provider maps every
  visitor to one user; persisting that on a public address means strangers
  sharing a disk, so it is opt-in (`AUTH_<ID>_PERSIST`). A non-persisting
  session gets the memory backends and the server refuses its writes.
- **A policy has a name and is given to groups; Everyone's is the default.** It
  has every setting and starts wide open. Any other decides only the settings it
  has, *in place of* Everyone's, so it can take away; where several of a person's
  decide the same one, the most generous holds (`resolvePolicy`). A setting that
  is absent is "same as Everyone", never "off". None for single users, on purpose.
- **Lifting a restriction is giving.** `overreach` therefore covers assigning,
  unassigning and deleting too, and `within` runs *before* the change: afterwards
  a policy manager would already hold what they gave their own group.
- **A guest's `'*'` is not every Pro app's data**: the gateway wants the id named.
- **Code checks capabilities, never a role's name.** The five roles are rows
  (`proserver/roles.mjs`), held by a user or a group, so custom roles need only
  an editor. `user.admin` is for Pro apps; the client asks `can('…')`.
- **Every change to the directory goes through `change()` in `directory.mjs`**,
  which holds its rules: one at a time under a lock, whoever *manages*
  something is out of reach of whoever cannot hand out roles (`PERSONAL`
  capabilities, a shell, do not count, but filling a group that gives any role
  does), nobody removes themselves or the last
  Administrator, a policy cannot give more than its author has, and the log is
  written in the same transaction. A new admin route uses it or has none of them.
- **`accounts.mjs` is the way back in, and must work when the window does not.**
  It reads only the database and sign-in settings, skips the rules about rank,
  and logs as `cli`. `rescue <name>` undoes any lockout. `BOOTSTRAP_ADMIN` acts
  only while there is no Administrator.
- **The Organization window** (`pro/Organization.tsx`, `OrgProperties.tsx`,
  `OrgParts.tsx`, with `org.ts` for the API, the store and the rules) is
  registered like BeanContainer, for sessions with `directory.read`.
  - It must not poll: a request counts as use, and an Administrator's session
    is the last that should never go idle.
  - **What is added to what goes through `pro/Picker.tsx`**, a searchable field
    with a list of what is there, never a tick for each. A new list like that
    uses `Adder` or `Picker`.
  - **It is made for 1000 users.** No cell lists people or groups: it is a number,
    and who they are is in Properties (`some()` where a sentence needs names).
    `Table` draws 150 rows and more as it is scrolled, one line each unless the
    column says `wrap`; `find` gives a long one a search of its own.
  - Changes to roles, memberships and who has a policy apply at once; a name, a description and a
    policy are saved. A save reloads first and asks if the policy has moved.
  - `builtInApps()` in `registry.ts` is recorded *before* the policy check, or a
    policy manager could offer only the apps they have themselves. Ids it does
    not know are packages, and an edit keeps them.
- **The shared drive is mounted at `/shared`, through a seam like the others.**
  `lib/sharedDrive.ts` imports nothing; `pro/sharedDrive.ts` holds the whole
  drive in memory and polls `?since=<revision>`; `store/fs.ts` merges its nodes
  into the same map, so every reader works on them. They are *never* persisted
  with the user's disk (`ownNodes`), and `reset()` leaves them alone.
  - **A shared change is not shown until the server has made it**, so there is
    nothing to roll back. `fs.write` there is fire-and-forget with an alert;
    anything that has to know uses `fs.put`.
  - **An editor saves against the version it opened, never the store's.** The
    poll updates the node under an open window, so by the time of the save the
    store already holds the other person's version, and naming that would
    overwrite it. `lib/documents.ts` (`useDocument`) keeps the version and asks
    the one conflict question; a new editor must go through it.
  - **A save is now a round trip**: text typed meanwhile is still unsaved, so
    `settle` compares before clearing `dirty`, and returns null so a close
    guard does not close over it.
  - **The poll must not touch `last_seen`** (`sessionUser`'s `touch: false`), or
    no session would ever go idle; retries at boot ask with `since=0` for the
    same reason. Its answer carries `access`, so a policy changed under an open
    desktop takes effect without a reload. It also stops on a 401 or 403; a 403
    empties the mount but keeps it, so an open editor cannot save into a
    `/shared` of the user's own.
  - Every change takes the one `shared_drive` row `FOR UPDATE`, so revision
    order is commit order and a `since` can never skip a change.
  - An anonymous provider never gets it, whatever the policy says.
- **S3 drives are mounts in the root**, through `lib/drives.ts`, the seam the shared
  drive goes through as well. `pro/drives.ts` keeps the list and mounts them,
  `pro/s3Drive.ts` is one; `pro/DriveForm.tsx` is the settings, for a person's own
  (`installDrives.tsx`, Preferences) and an organisation's (`OrgDrives.tsx`).
  - **A key goes in and never comes out.** No route, log line or error may hold one,
    and no store or record in the browser. It is sealed in `vault.mjs` with the drive,
    its owner and its endpoint authenticated, so an endpoint cannot be changed
    without entering the keys again.
  - **A user types the address the server connects to.** Every request goes through
    `outbound.mjs`, which checks the address *connected to*, not the name. Never
    make an S3 client without it.
  - **A bucket is not held whole.** `openFolder` fetches a folder and `load` a file's
    text; `read` is undefined until then. Whatever opens a file calls
    `fetchDocument` first, or the editor shows it as empty and saves that.
  - **Text and version travel together**, so a new listing leaves the version of a file
    whose text is here alone. Otherwise a save overwrites somebody else's without asking.
  - **Compare the ETag and send `If-Match`, both.** MinIO ignores the header on a
    delete. CI tests against RustFS only; run `drives.test.mjs` against MinIO by
    hand when `s3.mjs` changes.
  - It must not poll: buckets are charged for by the request.
- **The Pro login screen is a replica window**, like the parked Shut Down
  one, and imports no store. It asks for a **name first**, and the server
  (`POST /auth/discover`, `chooseProvider` in `proserver/auth/index.mjs`) says
  which provider that name uses: a password step for a local account, or
  straight to the identity provider with the name as `login_hint`. A guest
  stays a button under the first step. It moves by its tab and border like a
  managed window, through its own `pro/useDragWindow.ts` (no store, no render
  during the drag), clamped so the *tab* stays on screen: keeping only some
  of the window visible let it be pushed off the left edge with its handle.
- **The single-container image (`halicode/beanweb-pro`) is for trying Pro
  out, not for the hosts.** `docker/entrypoint.sh` runs Postgres, proserver,
  the Coffee Shop and nginx under one supervisor, and stops Postgres last
  with SIGINT. On the first start it seeds `admin` and `guest` local accounts
  (`BEANWEB_*_PASSWORD`, used once), and it keeps the session secret in
  `/data`. `beanweb-accounts` wraps `accounts.mjs` for `docker exec`, because
  that environment lacks the generated secret. It has no Pro apps.
- `proserver/` is standalone like `coffeeshop/`: its own `package.json`,
  `node --test` suite (`TEST_DATABASE_URL`, one schema per file), Dockerfile
  and compose file. Postgres is never given a published port -- sysweb1 has
  no firewall -- and the volume is every user's desktop: never `down -v`.
  `proserver/dev/idp.mjs` is a throwaway OIDC issuer for development and the
  tests, which run the whole OIDC round trip against it.

Not built yet: custom roles, packages pushed to
a group from the catalogue, an idle auto-logout and a single-app kiosk mode,
Claude through a server proxy, a self-service password change for local
accounts, per-file sync instead of whole-disk writes for a user's own disk, folder
permissions and a trash on the shared drive, and a top-level CSP on the Pro
hosts.

## Pro apps

A company app the whole office shares: a package with `editions: ["pro"]` and a
`backend` block, plus a container image the Pro server runs with a schema of its
own in the Pro database. `docs/pro-apps.md` is the contract for writing one;
`pkgs/crm/` + `proapps/crm/` (the Mini CRM) is the worked example;
`prodeployer/` runs them; `deploy/README.md` has the operator's side.

- **The guest still has no network.** `bw.api` is a bridge verb (`api.request`,
  gated by the `backend` permission) and the *host* makes the request, through
  `lib/packages/transport.ts`. Only `pro/main.tsx` installs a transport, so in
  the desktop edition the verb answers that the app needs Pro. `orgApps.ts` is
  the same seam for Coffee Shop's service status and admin actions. Both import
  nothing, which is what keeps `/api/pro` out of `dist/`; `pro/appApi.ts` may
  import only `transport` and `./api` for the boot rule above.
- **The path is confined twice.** `normaliseApiPath` in the bridge refuses a
  scheme, `//`, backslashes, control characters and any segment that decodes to
  `.`/`..` or holds a slash; the gateway refuses the same segments from the raw
  URL. Either alone would do, which is the point.
- **The gateway is where policy finally means something.** `/api/pro/apps/<id>/…`
  checks the session, that the user's policy allows the app (the first place the
  app list is *enforced* rather than presented -- this is data), the Origin, and
  that the service is running; strips Cookie and Authorization; forwards an
  allowlist of headers; and signs `X-BeanWeb-Identity` with a per-app secret.
  The service trusts that header and nothing else.
- **The service description comes from the catalogue on disk, never the
  browser.** An admin's deploy names an id; proserver reads `backend` out of the
  `.pkg` in `CATALOGUE_DIR`. The image must be digest-pinned and under
  `APP_IMAGE_PREFIXES`, checked by proserver *and again by the deployer*. The
  committed manifest holds an all-zero placeholder digest, which proserver
  refuses; CI writes the pushed one in with `pkgs/build.mjs --set`, so the
  `pkgs/crm` tests build into a temporary `--dist` and never over the published
  file.
- **App containers never touch the host's Docker.** They run inside appsd, a
  Docker-in-Docker container of the compose project's own, under the `apps`
  profile. The deployer has no listener and no ports, reaches appsd over TLS on
  an `internal` network with only the client half of the certificates
  (`subpath: client`), and builds every container from the fixed template in
  `plan.mjs`: read-only root, `CapDrop: ALL`, `no-new-privileges`, never
  privileged, never a bind. appsd itself *is* privileged; deploy/README.md says
  so plainly. It is the rootful `docker:dind` by default, because sysweb1's
  kernel (Ubuntu 23.10+ AppArmor) blocks the user namespaces rootless needs,
  and no container option can lift that; rootful also enforces the per-app
  limits. Rootless is opt-in (`APPSD_IMAGE`) and enforces only appsd's own.
- **Apps reach the database by a dotted name, `db.apps.internal`.** Their DNS
  is appsd's inner Docker resolver, which forwards only dotted names to the
  compose network's: plain `db` resolves inside appsd itself and comes back
  empty inside an app, so the first migration failed with `ENOTFOUND db`.
  The compose file aliases db on the `apps` network and the deployer swaps
  that host into apps' `DATABASE_URL` (`APP_DATABASE_HOST`). Any new name an
  app must resolve needs a dot too.
- **The schema ships in the image; the catalogue entry is the release.** A
  package is per user, the schema per organisation, so migrations cannot ride in
  the `.pkg`. An update is: snapshot (`pg_dump`, last five), the new image's
  `migrate` as a one-off job *while the old version serves*, then the swap and a
  health check -- and on any failure the working version stays or is put back.
  Rollback redeploys the previous image and never runs a down-migration, which
  is why migrations must be expand/contract and `serve` refuses only *pending*
  ones, never applied ones it does not know.
- **A user's package never runs ahead of its service.** Coffee Shop holds a Pro
  app's install or update until the deployed service is at least that version;
  admins see *Update Service…* first. Pending updates (`compareVersions`) apply
  to every package, Pro or not: a count on the *Installed* tab, *Update…*, and
  *Update All*.
- **Stopping keeps the data, always.** Nothing in proserver or the deployer drops
  a role, a schema or a table; that is a by-hand step, like `down -v`.
- **No `<form>` in a package.** The sandbox has no `allow-forms`, and a blocked
  submission never fires `submit` at all, so an `onsubmit` handler is dead code.
  The CRM's sheets shipped that way and were found only in a browser -- jsdom
  never runs a guest frame's script. Drive the browser.
- **The Mini CRM's rules live in the service** (`deals.mjs`, `complaints.mjs`;
  `records.mjs` is what the two share): stages, deadlines, the required reason
  for a lost deal and the required resolution. The window fetches them from
  `/options` and never carries a copy. An edit names the `version` it was based
  on (409 if stale) and sends only the fields changed. The service has no user
  list, so it remembers each identity it sees (`people`) as who work can be
  assigned to. A complaint can be deleted by an admin only.
- **A package must not poll `bw.api`.** Each call refreshes the session's
  `last_seen`, so a timer would defeat `SESSION_IDLE_MINUTES`.
- Each half tests where it lives: `tests/proapps.test.ts` and the two
  `coffeeshop-pro*` files (the second mocks `@/lib/edition` to be Pro),
  `proserver/test/apps.test.mjs`, `prodeployer/test/` (a fake appsd, and a real
  Postgres for the role isolation), `proapps/crm/test/`.

## BeanContainer

A Linux shell per Pro user: `src/pro/BeanContainer.tsx` (xterm.js) → a WebSocket
to `proserver/containers.mjs` → `proshell/`, the broker → `shellsd`, a Docker
daemon of its own → the user's container. `proshell/README.md` is the reference.

- **A role gives it (`container.use`), never a policy.** `apps: '*'` must not hand
  out a shell. The server adds `beancontainer` to a listed `apps` for whoever
  holds it, and `pro/main.tsx` registers the app only then, before `boot`.
- **`WITH_BEANCONTAINER=false` builds without it**, server and client alike; it is
  `true` unless set. The server's switch is `containers.mjs` not being in the
  image (`HAS_CONTAINERS`), so nothing else may import that file statically. The
  client's is the `__BEANCONTAINER__` define, read once in `pro/main.tsx`.
- **An upgrade is a GET, so the Origin check on writes does not cover it.**
  `upgrade()` in `app.mjs` repeats every check, and `containers.mjs` looks at the
  session again every 30 seconds with `touch: false`. Only typing counts as use.
- **`shellsd` is not `appsd`.** That one reaches the database and runs approved
  images. This one runs what users type, so it shares no network with either.
- **The container's own filesystem is the user's disk.** Nothing may remove a
  container but a reset, an erase (factory reset) or a deleted user, and `--overlay2=none` is what makes
  gVisor write to it at all rather than to memory.
- **Its own user's choice stops a container**: *Stop*, *Restart*, or the time
  they picked in *Container → Preferences…* passing with no window open
  (`proshell/keeps.mjs`, on a volume, as the broker restarts when nobody is there
  to ask) -- or an Administrator's *Stop…*. Never another user wanting the room: a full server refuses.
- **Organization's *Containers* goes through proserver** (`containers.manage`). Its
  memory and count are in `container_limits`, null for the `.env` value, and travel in
  the signed header of every attach: the broker has no database and no copy. Memory
  changes only on a stopped container.
- **`~/storage` is a volume, and only `erase` removes it.** `reset` must not. The
  mount is at `/storage` because the home folder's name is not known until
  `bean-init` has made the account; everything else goes by uid 1000, never by
  name.
- **The loop device needs direct I/O** (`daemon/start.sh`). Without it a write
  larger than the memory limit gets the container killed, under runc as well.
- **Mount it with `-t xfs`.** Without, busybox only tries filesystems the kernel has
  loaded, which passes on a machine that uses XFS and fails on one that does not.
  A loop device is the host's: give it back on every way out.
- **`daemon.json` holds Docker to `overlay2`.** The size limit per container
  needs it, on XFS with project quotas; Docker 29's default store has none.
- **A tab is a tmux session** (`main`, `tab-<8 hex>`), and tmux is the only list of them.
  Every one in a window stays attached; hidden ones keep their size
  (`visibility`, never `display: none`, which fits them to nothing). When a container
  stops every shell ends at once, so the last tab is kept by asking `live`, not state.
- **The broker sends `image/bean-attach` with every exec**: a container keeps the image it
  was made from, so nothing may depend on a newer copy being in it.
- **Closing a connection does not end a Docker exec**, so its tmux client would
  stay and hold the shell to its size. `bean-detach` is what removes it.
- **A paused WebSocket cannot be closed**: it never reads the other side's reply.
  Resume it first.
- **tmux keeps the history, not xterm**, because it redraws rather than scrolls.
  The wheel sends keys of our own that `image/tmux.conf` binds, and
  `assume-paste-time 0` keeps a fast wheel from being taken for a paste.
  `mouse on` would do it too, and take text selection from the browser.
- **The users' image is built without BuildKit** (Docker's API has none), so no
  `COPY --chmod` in `proshell/image/Dockerfile`.
- jsdom sees none of the above. Drive a browser against a real `shellsd`.

## Preferences

`apps/Preferences.tsx` is the settings panel: an **Appearance** box holding the
light/dark radios, a **Clock** box holding the 12/24-hour radios, a **Startup**
box with a checkbox per Be-menu app, and a **Disk** box holding the node count
and *Factory Reset…*.
R5 kept one preflet per setting in a Preferences folder; there is not enough
here for a folder, so this is one panel of labelled `Box`es — the shape a
preflet had, with more than one box in it.

- **Nothing is staged, so there is no OK or Revert.** Choosing Dark drops the
  curtain immediately and Reset asks for confirmation itself, which leaves a
  footer with nothing to commit. The close box is the way out.
- **This is the only place the theme changes.** The Be menu is applications and
  power, and a setting belongs in the settings panel. The radios are a view over
  `useSettings`, never their own state, so a theme restored from localStorage
  arrives already marked.
- **`lib/disk.ts` owns the factory reset**, because About offers it too and
  a destructive action's wording must not drift between the two places that
  offer it. `factoryReset()` is an explicit list of everything that outlives a
  reload — the disk, every setting (the API key included, via
  `useSettings.reset()` and its typed `DEFAULTS`), every installed package
  (`removePackage`, the prompt-free core of `uninstallPackage`) and Bean
  Challenge's progress. **A new persisted key has to be added there as well
  as to `tests/setup.ts`**; `tests/factoryreset.test.tsx` pushes every one off
  its default first and fails if the wipe misses it. Not `localStorage.clear()`
  and a reload: a debounced write still pending would land after the clear, and
  the packages store's open IndexedDB connection blocks a `deleteDatabase`.
- **The clock setting defaults to the locale's own habit**, resolved once as
  `DEFAULT_CLOCK` in `store/settings.ts` rather than written as a constant.
  Picking either literal would have changed the time under half the people who
  never open this panel; the setting exists to *disagree* with the locale, so
  the locale is what it starts from. Because the default is computed,
  `tests/setup.ts` resets to `DEFAULT_CLOCK` too — the same shape `model` uses
  with `DEFAULT_MODEL`.
- **The Deskbar formats with `hourCycle`, never `hour12: false`.** The h24
  cycle is a legal reading of that flag and writes midnight as `24:00`, which
  is not what anyone means by a 24-hour clock; `h12`/`h23` say it exactly. The
  radio labels carry a live sample of the current time in each format, so the
  choice is shown rather than described — a still, not a second clock: this
  panel owns no timer.
- The radio `name` comes from `useId()`. The app is a singleton today, but a
  second window would otherwise share the first one's radio group. The Clock
  box has a group of its own, or the two boxes' radios would be one set.

## Pulse

R5's smallest accessory: one window, one climbing bar per CPU. `lib/pulse.ts`
is the model and `apps/Pulse.tsx` the view -- the same division as Shut Down
and Bean Challenge, so the whole of the measurement tests under jsdom.

- **The core count is real and the split between them is not**, and the app
  says so itself under *Pulse → What Pulse measures…*. `coreCount()` is
  `navigator.hardwareConcurrency` clamped to 16. Everything below that is a
  seeded random walk around a baseline. Its five constants are tuned together
  and want measuring rather than nudging: clamping at zero rectifies the noise,
  so the resting mean lands well above `IDLE`, and the width of the walk is
  what decides how far above. `tests/pulse.test.ts` holds the resting mean
  under 10% and is the only thing watching them. Measuring per-core load for
  real means spinning a Web Worker on every core and counting iterations
  against a calibrated maximum -- an idle accessory that heats the machine in
  order to report that the machine is hot. That is why it is simulated and why it should
  stay simulated.
- **The baseline is real, and it comes from two measurements, not one.**
  `pressureOf` reads the sampler's own lateness, which catches the thread
  blocked outright. `jitterPressure` reads what fraction of the window's frames
  stuttered, which catches everything else. The model is fed whichever is
  higher.
- **Two wrong readings of "the machine is busy" came before that one, and a
  browser is what found both.** Anything long-running here works in slices --
  the BASIC interpreter, the Claude token stream -- so the sampling interval
  still fires roughly on time *and* Chrome still presents 60 frames a second.
  So **average frame time** does not move: measured, an idle desktop holds
  16.6–16.8 ms a frame and the same desktop running a BASIC loop swings
  between 12 and 24 with the mean unchanged, and Pulse did not budge. The
  **spread** of a window does move, but over a second's worth of frames a
  single stray long frame is near certain, and one outlier put an idle machine
  at 15%. What survives both is a **count**: frames longer than `JANK_RATIO`
  times the previous window's mean, as a fraction. Measured again: 0 of 60 at
  rest, 10–12 of 60 with a BASIC loop running. The window now reads 6% idle and
  climbs to around 40–50% with that loop.
- **A hidden tab is not sampled.** Timers there are throttled to about 1 Hz and
  a very late tick is indistinguishable from real load -- a blocked thread is
  late by seconds too, so no threshold separates them. The sampler stops on
  `visibilitychange` and drops its `last` timestamp, which is also what keeps
  the tab's return from reading as one enormous stall.
- **The rAF loop runs whether or not there is a canvas**, because it is half
  the measurement and not only the drawing. It is also the one animation loop
  here with no `version` gate: Bean Challenge and the BASIC screen redraw a
  board that changes on a tick, while Pulse *eases* every bar toward the last
  sample, so it has something new to draw on every frame.
- **A sample a second, and the easing is what makes that look animated.** This
  is an idle monitor, and a bar landing on a fresh figure four times a second
  reads as noise rather than as load. Easing and peak decay are therefore time
  constants in milliseconds, never per-frame fractions -- a per-frame constant
  travels twice as fast on a 120 Hz display as on a 60 Hz one, and cannot
  follow the rate either. `EASE_OF_PERIOD` ties a bar's travel to whichever
  rate the menu chose, so it spends its whole sample arriving instead of
  snapping in a fifth of it and then standing still, which is what a slower
  rate looks like otherwise. `RATES` and `DEFAULT_RATE` are exported so
  `tests/pulseapp.test.tsx` drives the real periods rather than restating them.
- **`layoutBars` is read by the canvas and by the readout row both.** The
  columns stop widening at a cap, so past a certain window width the group
  centres itself -- and a readout laid out with plain `flex: 1 1 0` kept
  spreading, leaving every number fanned away from its own column in a zoomed
  window. `fit()` writes the pitch and the offset onto the row as inline
  styles. jsdom has no layout, so nothing in the suite can catch a regression
  here; check it in a browser, zoomed.
- **The well is a screen, not chrome, and is deliberately not themed** -- the
  rule Terminal, the BASIC screen, Tetris and Bean Challenge already follow.
  The LED colours are in `apps/Pulse.tsx`, never in `pulse.css`: green below
  70% of a column, yellow above it, each unlit segment a dim copy of its own
  colour so the ladder reads as hardware rather than as an empty box.
- The refresh rate is component state rather than a persisted setting. Adding
  one to `store/settings.ts` would mean adding it to `tests/setup.ts`'s reset
  literal as well, which is more than a preference nobody will miss across a
  reload is worth. The three periods are half a second, one second and two.

## Responsive strategy

One breakpoint at **768px**. Above it, a real floating window manager. Below it,
`wm.css` forces every window full-bleed and hides all but the front-most
(`.b-window--front`, computed in `WindowLayer`); drag and resize are disabled and
the Deskbar becomes a bottom dock with a safe-area inset. `@media (pointer:
coarse)` separately grows hit targets — scrollbars, tab height, list rows —
without changing the desktop metrics. Touch works because everything is Pointer
Events, not mouse events.

## The Claude app and its API key

`apps/Claude.tsx` is the only thing here that calls a server other than our own.
It calls the Anthropic API **directly from the browser** with
`dangerouslyAllowBrowser: true`, because the desktop edition has no backend to
proxy through.

- The key is **entered by the user** and lives in `store/settings.ts` under
  `beanweb.settings.v1`. Never hard-code one, never commit one, never write one
  into the virtual filesystem, and never log it.
- Render it only through `maskKey()`. It must not appear in full anywhere.
- **It is never written in clear text.** `lib/keystore.ts` seals it with AES-GCM
  under a **non-extractable** `CryptoKey` kept in IndexedDB — the browser will
  encrypt and decrypt with that key but will never hand out its bytes — and only
  the ciphertext goes to `localStorage`. The key cannot simply be hashed: every
  request sends it to the API, so it has to come back out.
- **Sealing failing means not persisting, never persisting plainly.** Outside a
  secure context there is no `crypto.subtle`, and some private modes have no
  IndexedDB; `seal()` returns null there and the key lasts the session only.
- **The key is the one setting that is not there on the first tick.** `load()`
  is synchronous, the unseal is not, so `keyReady` resolves once the key has
  been decrypted into the store — `send()` in `apps/Claude.tsx` awaits it before
  concluding there is no key and prompting. Model and theme stay plain text
  because `index.html` reads the theme back before React boots.
- A record still holding a plaintext `apiKey` is from before this and is
  migrated on the next boot: adopted synchronously, then rewritten sealed, which
  is what takes the clear text off the disk.
- The security tradeoff is still real: any script on the page can call `unseal`
  as easily as the store does. Sealing defeats the passive cases — a profile
  dump, a synced backup, the next person at the machine — not a hostile script.
  Acceptable for a local desktop toy, the case the Anthropic docs sanction, and
  **not** acceptable for a public deploy. If this is ever hosted, the app needs
  a server-side proxy first.
- **The SDK is imported dynamically, and it is the only code-split in the
  desktop build** (the Pro build also splits the desktop from its login
  screen). It is the heaviest dependency here and the one no other app touches,
  so a static import put a quarter of the bundle in front of every desktop that
  never opens Claude; `loadSDK()` fetches it on the first call to the API and
  the entry chunk drops from 614 kB to 451 kB. Memoise the module, never the
  failure to fetch it -- `lib/keystore.ts`'s rule, and a cached rejection would
  wedge the app for the life of the tab after one dropped connection. Everything
  that touches the SDK at runtime is already async, error branches included, so
  awaiting the memo costs a microtask and nothing else. Note that no test covers
  this: `tests/claude.test.tsx` mocks the module, so the real import path only
  ever runs in a browser.
- Stream (`client.messages.stream`) and resend the **full**
  `Anthropic.MessageParam[]` history every turn — the API is stateless. Do not
  use assistant prefill; it returns 400 on the 4.6+ family.
- **The model is the user's choice, not a constant.** `lib/models.ts` holds the
  catalogue; `store/settings.ts` persists the selection. The default is
  `DEFAULT_MODEL` — the cheapest model we hold a price for — because the user
  asked for that, not because cheap is the right default in general.
- **Never hard-code request shape per model.** `requestShape()` derives
  `max_tokens` from the model's reported cap and only sends
  `thinking: {type:'adaptive'}` when `capabilities.thinking.types.adaptive`
  says so. Haiku 4.5 predates adaptive thinking and 400s if it is sent.
- Prices are **not** in the Models API. `PRICES` in `lib/models.ts` is a cached
  table and will drift; unpriced models still work, they just sort last.
- **Price is never shown to the user.** It orders the picker cheapest first and
  pins `DEFAULT_MODEL`, and that is all it is for — the menu and the status bar
  carry the model's name and nothing else. A cached table drifting is a
  cosmetic problem only as long as it stays off screen; do not put it back.
- `pollModels` keeps its in-flight guard in a **ref**, not state. Depending on a
  flag the callback also sets would re-fire the effect that calls it — the same
  infinite-loop shape as the `useShallow` rule above.
- Stream deltas are buffered in a ref and flushed on `requestAnimationFrame`,
  the same rule as window drag: never one render per token.
- `tests/keystore.test.ts` reaches the sealed path through `fake-indexeddb`,
  jsdom having none of its own, and boots a fresh copy of the store module for
  each case because `hydrateKey` runs once at import. It is the only cover for
  the migration.
- Tests must mock `@anthropic-ai/sdk`. No test may make a network call. Copy the
  real error classes onto the mock so `instanceof` branches still work — see
  `tests/claude.test.tsx`.

## Conventions

- R5 used **Alt** for shortcuts where other systems use Ctrl. Keep it that way
  (`Alt+W` close, `Alt+O` open, `Alt+S` save, `Alt+Tab` cycle); leave Ctrl to
  the browser. BASIC's `F5` and `Esc` are the deliberate exception — they are
  QBasic's keys, and the app is imitating QBasic, not the Tracker.
- **A menu `shortcut:` label is only a label.** Nothing binds it; the app still
  needs the key in its own `onKeyDown`. BASIC advertised `Alt+S` for a while
  without handling it.
- Menus render through a portal into `document.body` so window `overflow:
  hidden` cannot clip them.
- **Right-click is one mechanism, `useContextMenu()` in `widgets/Menu.tsx`.**
  It hands `MenuPanel` a zero-size `DOMRect` at the pointer, so the panel's own
  measure-and-nudge keeps a menu opened in the bottom corner on screen. `open`
  also stops propagation, which is what lets a Tracker item's menu win over the
  folder background behind it without either knowing about the other. The
  places wired today: the desktop (the Be menu, as R5 did), a desktop icon,
  a Tracker item and a Tracker's empty space, a window tab, and a Deskbar
  entry.
- **The Be menu is sectioned by `AppDef.category`**, with separators and no
  captions: the applications (`native`, the default), the games (`game` —
  Tetris and Bean Challenge), then what Coffee Shop installed (`package`). A
  section with nothing in it is left out, so there is no doubled separator
  until something is installed. `system` is Preferences, listed under *About
  BeanWeb…* rather than among the applications, because it is about the
  desktop rather than something you do on it. `package` is set by
  `registerPackageApp` and is not a manifest field: a third-party app cannot
  list itself among the system's own. `shell/appMenu.ts` builds it once for
  both the Deskbar and the desktop's right-click.
- **Only override the native menu where there is something better.** A text
  field keeps the browser's, because ours cannot paste — the clipboard is the
  browser's to give — and replacing it would take away the one item the user
  opened it for. The desktop's handler is guarded with `e.target ===
  e.currentTarget` for the same reason: an event that merely bubbled up out of
  a window or an input is not the desktop's to answer.
- **A context-menu action takes what it acts on, never what is selected.**
  Right-clicking a file selects it and opens the menu in one handler, so an
  item closed over `selected` still holds the *previous* selection when it
  runs — Tracker's delete deleted the wrong file until it became
  `trashNode(path)`. `tests/contextmenu.test.tsx` keeps that honest.
- **Click-to-focus needs `preventDefault()`.** Calling `.focus()` from a
  `pointerdown` handler on a non-focusable element is not enough: the browser's
  default `mousedown` action then moves focus to the body and undoes it. The
  Terminal focuses its prompt this way, and skips both the call and the
  `preventDefault` when the click lands on output text so selection still
  works. jsdom does not implement that default blur, so this class of bug
  passes a headless test and only shows up in a real browser.
- **The desktop icon column is a literal in `shell/DesktopIcons.tsx`**, not a
  view of the filesystem: beanweb, home, Terminal, Coffee Shop, Trash (and
  `shared` above Trash while a shared drive is mounted), on a
  fixed 76px pitch down the left edge. An app earns a place there by being one
  a user reaches for cold — the store is one, which is why it sits above Trash
  rather than only in the Deskbar menu. **Trash keeps the foot of the column**,
  so anything new is inserted above it and Trash moves down.
- **The user's pins go between the literal and Trash.** *Pin to Desktop* on an
  app in Tracker or on a running app's Deskbar entry adds its id to
  `settings.pinned`; *Remove from Desktop* on the icon (or the same two places)
  takes it off. `lib/pins.ts` is the one rule for what may be pinned — never a
  hidden app, never one the literal already carries — so the three menus
  cannot disagree. The icon list is *derived* from the literal, the pins and
  `useApps()`, with only dragged positions held as state: an uninstalled
  package's pin is kept but not drawn, and reappears if it is reinstalled. A
  column that would run off the foot of the screen wraps to a second one,
  and Trash stays at the foot of the first. Pins that would run off the
  *right* edge fold into one *N more* icon in the last free slot, whose
  double-click, tap or right-click lists them -- not a scrolling layer,
  because the icon layer is `pointer-events: none` so the desktop under it
  keeps its clicks, and `.b-desktop` clips.
  Dragged positions are still per-session.
- **Launch at Startup is the pins' sibling.** `settings.startup` is the list of
  app ids the desktop opens on boot and on every reboot, in list order so the
  last is in front; `lib/startup.ts` is its one rule (any app that is not
  hidden -- Terminal and Coffee Shop included, since opening one is not
  drawing it twice) and its one menu item, a checked *Launch at Startup*
  offered on an app in Tracker, a Deskbar entry, an app's desktop icon and as
  a checklist in Preferences. It defaults to `['tracker']`, which opens on
  home as every boot always did. **Missing is not empty**: a record without
  the field boots on that default, while `[]` is someone who unticked
  everything and gets a bare desktop. An id that no longer resolves is kept
  and skipped, as a pin is.
- **A desktop icon's label wraps to two lines; it does not ellipsise.**
  `Coffee Shop` on one 72px line came out `Coffee S…`, which reads as a
  different name. The clamp is two lines because the pitch is fixed, and a
  single overlong word still breaks and then clips. jsdom has no layout, so
  nothing in the suite can catch a regression here — check it in a browser.
- **Stacking is a fixed ladder** of `--z-*` tokens (icons 10, windows 100,
  Deskbar 9500, menu 9800, alert 9900). `.b-window-layer` establishes a stacking
  context at 100, so per-window z values compete only with each other and can
  never climb over the Deskbar.
- **Two layering rules that are easy to reintroduce:** `.b-window-frame` must
  keep `position: relative` or its absolute resize handles anchor to the wrong
  box and the north handle turns a window drag into a resize; and
  `.b-window-tabrow` must stay `pointer-events: none` (with `auto` on the tab)
  or the transparent strip beside the tab silently eats clicks.
- Modals are promise-based and queue in the store, newest on top:
  `showAlert(kind, title, text, buttons, default)` resolves to the index of the
  button pressed, and `showSavePanel(title, directory, name)` /
  `showOpenPanel(title, directory)` resolve to the chosen path or `null` if
  cancelled. `SavePanel` renders before `Alerts` in `Desktop`, so its own
  overwrite confirmation paints above it.
- **One file panel serves both modes.** Save and open share a queue, a
  component and a `SavePanelState`; `mode` picks the confirm rule (save asks
  before replacing, open refuses a name that is not a document and treats a
  folder name as a navigation) and the labels. Do not fork a second component
  for it — R5 had one `BFilePanel` too.
- **A cancelled save must cancel the close.** `save()` returns `string | null`;
  StyledEdit's close guard returns `false` when it gets `null`, otherwise
  backing out of the save panel would still throw the document away.
- All icon artwork is original SVG. Do not add Be Inc. or Haiku assets — this is
  an homage, and `About` says so on screen.

## Not built yet

Replicants, the 3×3 Workspaces switcher, DeskCalc, NetPositive, and media
apps. Window stacking/tiling (dragging one tab onto another) is not implemented;
tab *sliding* along the top edge is, via Shift-drag.

**Draw's marquee and multiple selection.** One object is selected at a time
today. `unionBounds` and `containsBounds` in `lib/draw/geom.ts` are already the
predicates a marquee needs.

**Bean Challenge's level editor.** Not built, but everything it needs is:
`formatLevel` round-trips a board back to text, `formatLevelFile` /
`parseLevelFile` give a level a form StyledEdit can already open (`.bcl`, in the
empty `/boot/home/beanchallenge`), `validateLevel` is the warning list, `packs.ts`
is where a user pack joins the built-in one, `drawTile` is the palette's artwork,
and `replay` is the "verify solvable" button. It should be its own window, and it
will need a `useCloseGuard` — it is the first thing here that holds unsaved work.
