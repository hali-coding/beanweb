/*
 * IconEdit -- a pixel editor for BeanWeb icons, and the worked example of a
 * BeanWeb package.
 *
 * Plain ES2020 in one file. There is no build step and no framework on
 * purpose: a package is whatever you put in the zip, and the smallest honest
 * demonstration of that is a file the browser can run as it stands.
 *
 * Everything it touches goes through `window.bw`. It has no access to the
 * desktop's storage and cannot reach the network. What makes it look like part
 * of the desktop is the desktop's: the menu bar and the file panels are drawn
 * outside this frame (`bw.setMenus`, `bw.openPanel`), and everything inside it
 * is `bw.ui` and the stylesheet that comes with it. The only styles below are
 * where things go.
 */

const { ui } = bw

const SIZE_DEFAULT = 32
const TRANSPARENT = 255
const UNDO_DEPTH = 40

/*
 * The palette is part of the file format: a `.bicon` stores an index per
 * pixel, so these sixteen entries are what the digits mean. Appending is safe;
 * reordering silently recolours every icon ever saved.
 */
const PALETTE = [
  '#000000', '#ffffff', '#808080', '#c0c0c0',
  '#404040', '#e2504a', '#ff9c00', '#ffc900',
  '#6fae5a', '#2f7d32', '#4a7fd4', '#29487d',
  '#8f5fbf', '#d47fa8', '#8a6642', '#336698',
]

const DIGITS = '0123456789abcdef'
const TOOLS = { pencil: 'Pencil', eraser: 'Eraser', fill: 'Fill', pick: 'Pick' }
const SIZES = [16, 32]

/* --- the document ------------------------------------------------------- */

const doc = {
  size: SIZE_DEFAULT,
  pixels: new Uint8Array(SIZE_DEFAULT * SIZE_DEFAULT).fill(TRANSPARENT),
  path: null,
  name: 'Untitled.bicon',
}

let tool = 'pencil'
let colour = 0
let undo = []
let redo = []
/** What is on the disk. Compared with, so undoing back to it is not a change. */
let saved = ''

const clone = () => ({ size: doc.size, pixels: doc.pixels.slice() })
const isDirty = () => serialise() !== saved

function pushUndo() {
  undo.push(clone())
  if (undo.length > UNDO_DEPTH) undo.shift()
  redo = []
}

/** Swap the picture for the last one on `from`, leaving this one on `to`. */
function stepBack(from, to) {
  const other = from.pop()
  if (!other) return
  to.push(clone())
  doc.size = other.size
  doc.pixels = other.pixels
  layout()
  changed()
}

let told = null

/** After every edit: the title's mark, the menus and the status line. */
function changed() {
  const dirty = isDirty()
  if (dirty !== told) void bw.setDirty((told = dirty))
  paintMenus()
  paintStatus()
}

/* --- the file format ----------------------------------------------------
 * `beanicon 1 <size>` then one line per row, one character per pixel: a hex
 * digit indexes the palette and `.` is transparent. Text, so a `.bicon` opens
 * in StyledEdit and reads as a picture of itself.
 */

function serialise() {
  const lines = [`beanicon 1 ${doc.size}`]
  for (let y = 0; y < doc.size; y++) {
    let row = ''
    for (let x = 0; x < doc.size; x++) {
      const v = doc.pixels[y * doc.size + x]
      row += v === TRANSPARENT ? '.' : DIGITS[v]
    }
    lines.push(row)
  }
  return lines.join('\n') + '\n'
}

function parse(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const header = /^beanicon\s+1\s+(\d+)$/.exec(lines[0] || '')
  if (!header) throw new Error('That is not a .bicon file.')

  const size = Number(header[1])
  if (size < 4 || size > 64) throw new Error(`A ${size}-pixel icon is out of range.`)

  const pixels = new Uint8Array(size * size).fill(TRANSPARENT)
  for (let y = 0; y < size; y++) {
    const row = lines[y + 1] || ''
    for (let x = 0; x < size; x++) {
      const ch = row[x]
      if (!ch || ch === '.') continue
      const index = DIGITS.indexOf(ch.toLowerCase())
      if (index >= 0) pixels[y * size + x] = index
    }
  }
  return { size, pixels }
}

/** The icon as an SVG of one rect per opaque pixel, for opening it in Draw. */
function toSvg() {
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${doc.size} ${doc.size}" width="${doc.size * 8}" height="${doc.size * 8}">`,
  ]
  for (let y = 0; y < doc.size; y++) {
    for (let x = 0; x < doc.size; x++) {
      const v = doc.pixels[y * doc.size + x]
      if (v === TRANSPARENT) continue
      parts.push(`<rect x="${x}" y="${y}" width="1" height="1" fill="${PALETTE[v]}"/>`)
    }
  }
  parts.push('</svg>')
  return parts.join('\n') + '\n'
}

/* --- the window ----------------------------------------------------------- */

const style = document.createElement('style')
style.textContent = `
.ie-main { flex: 1 1 auto; min-height: 0; display: flex; gap: 8px; padding: 8px; }
.ie-tools { flex: none; display: flex; flex-direction: column; gap: 4px; }
.ie-stage { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; justify-content: center;
            background: var(--panel-darken-2); }
.ie-canvas { image-rendering: pixelated; cursor: crosshair; touch-action: none; }
.ie-side { flex: none; width: 104px; display: flex; flex-direction: column; gap: 10px; }
.ie-palette { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; }
.ie-swatch { height: 22px; padding: 0; border: none; box-shadow: inset 0 0 0 1px var(--panel-darken-3); }
.ie-swatch[data-colour="t"] {
  background: repeating-conic-gradient(#bbb 0 25%, #fff 0 50%) 0 0 / 8px 8px; }
.ie-swatch[aria-pressed="true"], .ie-swatch:focus-visible { outline: 2px solid var(--navigation); outline-offset: 1px; }
.ie-previews { display: flex; align-items: flex-end; gap: 8px; }
.ie-preview { padding: 3px; box-sizing: content-box; background: var(--document); image-rendering: pixelated; }`
document.head.append(style)

const swatch = (value, name, background) =>
  ui.el('button', {
    type: 'button', class: 'ie-swatch', title: name, 'aria-label': name,
    data: { colour: value }, style: background ? { background } : {}, onClick: () => selectColour(value),
  })

const canvas = ui.el('canvas', { class: 'ie-canvas', 'aria-label': 'Icon' })
const stage = ui.el('div', { class: 'ie-stage bevel-thin-sunken' }, canvas)
const status = ui.statusLine()
const previews = SIZES.slice().reverse().map((px) => {
  const el = ui.el('canvas', { class: 'ie-preview bevel-thin-sunken', title: `${px}×${px}` })
  el.width = el.height = px
  return el
})

document.body.append(
  ui.el('div', { class: 'ie-main' },
    ui.el('div', { class: 'ie-tools' },
      Object.entries(TOOLS).map(([id, name]) =>
        ui.button(name, () => selectTool(id), { pressed: id === tool, data: { tool: id } }))),
    stage,
    ui.el('div', { class: 'ie-side' },
      ui.el('div', { class: 'ie-palette' }, swatch('t', 'Transparent'), PALETTE.map((c, i) => swatch(i, c, c))),
      ui.el('div', { class: 'ie-previews' }, previews))),
  status,
)

const ctx = canvas.getContext('2d')

let shown = ''

/** Sent to the desktop only when something in them is different. */
function paintMenus() {
  const dirty = isDirty()
  const state = [dirty, undo.length > 0, redo.length > 0, doc.size, tool].join()
  if (state === shown) return
  shown = state
  void bw.setMenus([
    {
      title: 'File',
      items: [
        { label: 'New', shortcut: 'Alt+N', onSelect: actNew },
        { label: 'Open…', shortcut: 'Alt+O', onSelect: actOpen },
        { separator: true },
        { label: 'Save', shortcut: 'Alt+S', disabled: !dirty && !!doc.path, onSelect: actSave },
        { label: 'Save as…', shortcut: 'Alt+Shift+S', onSelect: actSaveAs },
        { label: 'Export SVG…', shortcut: 'Alt+E', onSelect: actExportSvg },
        { separator: true },
        { label: 'Close', shortcut: 'Alt+W', onSelect: () => bw.close() },
      ],
    },
    {
      title: 'Edit',
      items: [
        { label: 'Undo', shortcut: 'Alt+Z', disabled: !undo.length, onSelect: () => stepBack(undo, redo) },
        { label: 'Redo', shortcut: 'Alt+Shift+Z', disabled: !redo.length, onSelect: () => stepBack(redo, undo) },
      ],
    },
    {
      title: 'Icon',
      items: SIZES.map((px) => ({ label: `${px} × ${px}`, checked: doc.size === px, onSelect: () => resize(px) })),
    },
    {
      title: 'Tool',
      items: Object.entries(TOOLS).map(([id, name], i) => ({
        label: name, shortcut: `Alt+${i + 1}`, checked: tool === id, onSelect: () => selectTool(id),
      })),
    },
  ])
}

/* --- painting ------------------------------------------------------------ */

let cell = 8

function layout() {
  const pad = 8
  const w = Math.max(stage.clientWidth - pad, 32)
  const h = Math.max(stage.clientHeight - pad, 32)
  cell = Math.max(2, Math.floor(Math.min(w, h) / doc.size))
  canvas.width = canvas.height = doc.size * cell
  paint()
}

function paint() {
  const px = doc.size * cell
  // The chequerboard shows through wherever a pixel is transparent.
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, px, px)
  ctx.fillStyle = '#e0e0e0'
  const check = Math.max(cell, 4)
  for (let y = 0; y * check < px; y++) {
    for (let x = 0; x * check < px; x++) {
      if ((x + y) % 2) ctx.fillRect(x * check, y * check, check, check)
    }
  }

  for (let y = 0; y < doc.size; y++) {
    for (let x = 0; x < doc.size; x++) {
      const v = doc.pixels[y * doc.size + x]
      if (v === TRANSPARENT) continue
      ctx.fillStyle = PALETTE[v]
      ctx.fillRect(x * cell, y * cell, cell, cell)
    }
  }

  // Grid lines only when a cell is big enough for them not to be the picture.
  if (cell >= 6) {
    ctx.strokeStyle = 'rgba(0,0,0,.12)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let i = 1; i < doc.size; i++) {
      ctx.moveTo(i * cell + 0.5, 0)
      ctx.lineTo(i * cell + 0.5, px)
      ctx.moveTo(0, i * cell + 0.5)
      ctx.lineTo(px, i * cell + 0.5)
    }
    ctx.stroke()
  }

  paintPreviews()
}

function paintPreviews() {
  for (const el of previews) {
    const c = el.getContext('2d')
    c.clearRect(0, 0, el.width, el.height)
    const s = el.width / doc.size
    for (let y = 0; y < doc.size; y++) {
      for (let x = 0; x < doc.size; x++) {
        const v = doc.pixels[y * doc.size + x]
        if (v === TRANSPARENT) continue
        c.fillStyle = PALETTE[v]
        c.fillRect(x * s, y * s, Math.ceil(s), Math.ceil(s))
      }
    }
  }
}

function paintStatus() {
  status.set(
    doc.path || 'Not saved yet',
    ui.spacer(),
    `${doc.size}×${doc.size}  ·  ${TOOLS[tool]}  ·  ${colour === 't' ? 'transparent' : PALETTE[colour]}`,
  )
}

/* --- editing -------------------------------------------------------------- */

/** Flood fill with an explicit stack -- the recursive one overflows on 32×32. */
function flood(x, y, value) {
  const target = doc.pixels[y * doc.size + x]
  if (target === value) return
  const stack = [[x, y]]
  while (stack.length) {
    const [cx, cy] = stack.pop()
    if (cx < 0 || cy < 0 || cx >= doc.size || cy >= doc.size) continue
    const at = cy * doc.size + cx
    if (doc.pixels[at] !== target) continue
    doc.pixels[at] = value
    stack.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1])
  }
}

/** Whether this stroke has its undo step yet: one that changes nothing has none. */
let stroke = false

function apply(x, y, first) {
  if (first) stroke = false
  if (x < 0 || y < 0 || x >= doc.size || y >= doc.size) return
  const there = doc.pixels[y * doc.size + x]
  if (tool === 'pick') {
    selectColour(there === TRANSPARENT ? 't' : there)
    return
  }
  const value = tool === 'eraser' || colour === 't' ? TRANSPARENT : colour
  if (there === value || (tool === 'fill' && !first)) return
  if (!stroke) pushUndo()
  stroke = true
  if (tool === 'fill') flood(x, y, value)
  else doc.pixels[y * doc.size + x] = value
  paint()
  changed()
}

let drawing = false

function cellAt(event) {
  const rect = canvas.getBoundingClientRect()
  return [
    Math.floor((event.clientX - rect.left) / cell),
    Math.floor((event.clientY - rect.top) / cell),
  ]
}

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  drawing = true
  canvas.setPointerCapture(e.pointerId)
  const [x, y] = cellAt(e)
  apply(x, y, true)
})
canvas.addEventListener('pointermove', (e) => {
  if (!drawing) return
  const [x, y] = cellAt(e)
  apply(x, y, false)
})
for (const end of ['pointerup', 'pointercancel']) canvas.addEventListener(end, () => { drawing = false })
// A right-click takes the colour under it, without changing tool.
canvas.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  const [x, y] = cellAt(e)
  const v = doc.pixels[y * doc.size + x]
  if (v !== undefined) selectColour(v === TRANSPARENT ? 't' : v)
})

/* --- controls ------------------------------------------------------------ */

function selectTool(next) {
  tool = next
  for (const b of document.querySelectorAll('[data-tool]')) {
    b.setAttribute('aria-pressed', String(b.dataset.tool === next))
  }
  paintMenus()
  paintStatus()
}

function selectColour(next) {
  colour = next === 't' ? 't' : Number(next)
  for (const b of document.querySelectorAll('[data-colour]')) {
    b.setAttribute('aria-pressed', String(b.dataset.colour === String(next)))
  }
  paintStatus()
}

function resize(size) {
  if (size === doc.size) return
  pushUndo()
  // Resizing keeps the top-left corner rather than scaling: an icon is drawn
  // pixel by pixel, and interpolating one is never what you meant.
  const next = new Uint8Array(size * size).fill(TRANSPARENT)
  const n = Math.min(size, doc.size)
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) next[y * size + x] = doc.pixels[y * doc.size + x]
  }
  doc.size = size
  doc.pixels = next
  layout()
  changed()
}

/* --- files ----------------------------------------------------------------
 * The panel is the desktop's, and picking a file in it is what lets this
 * package reach that file -- until the window closes. `openPanel` and
 * `savePanel` resolve to `{ path, name }`, or null when cancelled.
 */

const ICONS = { types: ['.bicon'] }
const stem = () => doc.name.replace(/\.bicon$/i, '') || 'icon'

/** Before anything that throws the picture away. False if it must not be. */
async function confirmDiscard(what) {
  if (!isDirty()) return true
  const answer = await bw.alert(`Save changes to "${doc.name}" before ${what}?`, 'warn', ['Cancel', "Don't save", 'Save'])
  return answer === 1 || (answer === 2 && (await actSave()))
}

/** The window now shows this picture, and it is what is on the disk. */
function adopt(picture, path, name) {
  doc.size = picture.size
  doc.pixels = picture.pixels
  doc.path = path
  doc.name = name
  undo = []
  redo = []
  saved = serialise()
  layout()
  changed()
  void bw.setTitle(name)
}

async function actNew() {
  if (!(await confirmDiscard('starting another'))) return
  adopt({ size: doc.size, pixels: new Uint8Array(doc.size * doc.size).fill(TRANSPARENT) }, null, 'Untitled.bicon')
}

async function actOpen() {
  if (!(await confirmDiscard('opening another'))) return
  const file = await bw.openPanel(ICONS)
  if (file) await load(file.path, file.name)
}

async function load(path, name) {
  try {
    const text = await bw.fs.read(path)
    if (text === null) throw new Error(`${name} is not there any more.`)
    adopt(parse(text), path, name)
  } catch (err) {
    await bw.alert(`Could not open ${name}.\n\n${err.message}`, 'stop')
  }
}

/** Both resolve to whether the picture is on the disk, for the close prompt. */
async function actSave() {
  return doc.path ? write(doc.path, doc.name) : actSaveAs()
}

async function actSaveAs() {
  const file = await bw.savePanel(doc.name, ICONS)
  return file ? write(file.path, file.name) : false
}

async function write(path, name) {
  const text = serialise()
  try {
    await bw.fs.write(path, text)
  } catch (err) {
    await bw.alert(`"${name}" was not saved.\n\n${err.message}`, 'stop')
    return false
  }
  doc.path = path
  doc.name = name
  saved = text
  void bw.setTitle(name)
  changed()
  // Drawn on meanwhile: that much is not saved, so do not close over it.
  return !isDirty()
}

async function actExportSvg() {
  const file = await bw.savePanel(`${stem()}.svg`, { types: ['.svg'] })
  if (!file) return
  try {
    await bw.fs.write(file.path, toSvg())
    status.set(`Exported to ${file.path}`)
  } catch (err) {
    await bw.alert(`Could not export.\n\n${err.message}`, 'stop')
  }
}

/* --- boot ----------------------------------------------------------------- */

window.addEventListener('resize', layout)
bw.onSave(actSave)

void (async () => {
  saved = serialise()
  selectTool('pencil')
  selectColour(0)
  layout()
  changed()

  // `ready` reports the document the window was launched on, when Tracker
  // opened a .bicon with this app.
  const info = await bw.ready()
  if (info.path) await load(info.path, info.path.split('/').pop())
  else await bw.setTitle(doc.name)
})()
