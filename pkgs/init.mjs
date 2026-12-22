#!/usr/bin/env node
/*
 * Scaffold a new package directory.
 *
 *   node pkgs/build.mjs init beanpaint
 *
 * The templates live here as strings rather than as a `template/` directory,
 * for the same reason `build.mjs` imports nothing from `src/`: a scaffold that
 * is itself a package directory would be built by `build.mjs`'s bare form and
 * published by the Packages workflow, and would then have to be excluded from
 * both. One file with no directory to skip is cheaper than that coupling.
 *
 * What it writes is a *working* package -- built, installed and opened it does
 * something -- not a stub with holes to fill in. The manifest is the only file
 * you have to edit before publishing, and only its `id`.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Directory names, and therefore the tail of the default id. */
const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** `bean-paint` -> `Bean Paint`. Only a starting point; `--name` overrides it. */
const titleCase = (slug) =>
  slug
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')

/**
 * The placeholder id.
 *
 * `com.example.` deliberately: the id is the install key and is fixed for the
 * life of the package, so a default that reads as a placeholder is one an
 * author notices. Two packages that both shipped as `com.beanweb.something`
 * would be the same application to every BeanWeb that saw them.
 */
const defaultId = (slug) => `com.example.${slug.split('-').join('')}`

const typesOf = (extensions) => (extensions.length ? extensions : ['.txt'])

function manifestFor({ id, name, slug, publisher, summary, description, extensions }) {
  // Written by hand rather than through JSON.stringify of an object: the field
  // order in docs/packages.md is the order an author reads them in, and the
  // window box stays on one line the way iconedit's does.
  const lines = [
    '{',
    '  "format": 2,',
    `  "id": ${JSON.stringify(id)},`,
    `  "name": ${JSON.stringify(name)},`,
    '  "version": "1.0.0",',
    '  "kind": "sandboxed",',
    '  "entry": "main.js",',
    `  "publisher": ${JSON.stringify(publisher)},`,
    `  "summary": ${JSON.stringify(summary)},`,
  ]
  // Unlike summary, left out entirely rather than defaulted: it is the longer
  // pitch, and a placeholder one is worse than no row in the detail pane.
  if (description) lines.push(`  "description": ${JSON.stringify(description)},`)
  lines.push(
    '  "icon": "icon.svg",',
    '  "window": { "defaultW": 480, "defaultH": 360, "minW": 280, "minH": 200 },',
  )
  if (extensions.length) lines.push(`  "extensions": ${JSON.stringify(extensions)},`)
  // The types it opens, or plain text: enough to be a working editor, and
  // nothing of the user's that they have not picked.
  lines.push('  "permissions": ["documents"],', `  "documents": ${JSON.stringify(typesOf(extensions))}`, '}', '')
  return lines.join('\n')
}

/*
 * A generic application icon on the 32-unit grid BeanWeb draws its own on: a
 * grey window under a partial-width yellow tab. Replace it -- an icon is how
 * an application is recognised in Tracker and the Deskbar, and every package
 * shipping this one looks like every other.
 */
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <path d="M3.5 4.5h12v4h13v20h-25z" fill="#d8d8d8"/>
  <path d="M3.5 4.5h12v4h-12z" fill="#ffc900"/>
  <g fill="#8c9098">
    <rect x="7" y="13" width="18" height="2"/>
    <rect x="7" y="18" width="18" height="2"/>
    <rect x="7" y="23" width="11" height="2"/>
  </g>
  <path d="M3.5 8.5h12" stroke="#3a4049" stroke-width="1" opacity=".4"/>
  <path d="M3.5 4.5h12v4h13v20h-25z" fill="none" stroke="#3a4049" stroke-width="1.5"
        stroke-linejoin="round"/>
</svg>
`

function entryFor({ name, extensions }) {
  const [type] = typesOf(extensions)

  return `/*
 * ${name} -- a BeanWeb package.
 *
 * Plain ES2020 in one file with no build step: a package is whatever is in the
 * zip, and the browser runs this as it stands. Everything it can reach goes
 * through \`window.bw\`; docs/packages.md is the whole API.
 *
 * The window is the desktop's. It draws the menu bar and the file panels, and
 * \`bw.ui\` and the stylesheet already in this page are the ones it is made of
 * itself, so there is no colour in here and dark mode needs nothing done.
 *
 * Three things this frame cannot do, all on purpose:
 *
 *   - \`alert()\`, \`confirm()\` and \`prompt()\` are blocked. Ask with
 *     \`bw.alert(text, kind, buttons)\`, which resolves the index of the button
 *     pressed, or with \`ui.prompt\` and \`ui.sheet\`.
 *   - A \`<form>\` never submits, and its \`submit\` event never fires.
 *     \`ui.sheet\` handles Enter for you.
 *   - \`fetch()\` never leaves: a package cannot send anywhere what it reads.
 */

const { ui } = bw

const UNTITLED = 'Untitled${type}'

const doc = {
  /** Where it is on the disk, or null for one that never has been. */
  path: null,
  name: UNTITLED,
  /** The text as it is there. */
  saved: '',
}

/* --- the window ---------------------------------------------------------- */

const text = ui.textField({ multiline: true, label: 'Text', onInput: changed })
text.style.flex = '1'
const status = ui.statusLine()
document.body.append(text, status)

const isDirty = () => text.value !== doc.saved

/** After every change: the mark in the title, the menus and the status line. */
function changed() {
  void bw.setDirty(isDirty())
  void bw.setMenus([
    {
      title: 'File',
      items: [
        { label: 'New', shortcut: 'Alt+N', onSelect: startNew },
        { label: 'Open…', shortcut: 'Alt+O', onSelect: open },
        { separator: true },
        { label: 'Save', shortcut: 'Alt+S', disabled: !isDirty(), onSelect: save },
        { label: 'Save as…', shortcut: 'Alt+Shift+S', onSelect: saveAs },
        { separator: true },
        { label: 'Close', shortcut: 'Alt+W', onSelect: () => bw.close() },
      ],
    },
  ])
  status.set(doc.path || 'Not saved yet', ui.spacer(), text.value.length + ' chars')
}

/** The window now shows this document. */
function adopt(path, name, content) {
  Object.assign(doc, { path, name, saved: content })
  text.value = content
  void bw.setTitle(name)
  changed()
}

/* --- files ---------------------------------------------------------------
 *
 * Picking a file in the desktop's panel is what lets this package reach it,
 * and only that file, until the window closes. The \`documents\` list in
 * manifest.json is the types it may ask for.
 */

async function startNew() {
  if (await confirmDiscard('starting another')) adopt(null, UNTITLED, '')
}

async function open() {
  if (!(await confirmDiscard('opening another'))) return
  const file = await bw.openPanel()
  if (file) await load(file.path, file.name)
}

async function load(path, name) {
  const content = await bw.fs.read(path)
  if (content === null) await bw.alert('"' + name + '" is not there any more.', 'stop')
  else adopt(path, name, content)
}

/** Both resolve to whether it was saved, which is what the close prompt asks. */
async function save() {
  return doc.path ? write(doc.path, doc.name) : saveAs()
}

async function saveAs() {
  const file = await bw.savePanel(doc.name)
  return file ? write(file.path, file.name) : false
}

async function write(path, name) {
  const content = text.value
  try {
    await bw.fs.write(path, content)
  } catch (err) {
    await bw.alert('"' + name + '" was not saved. ' + err.message, 'stop')
    return false
  }
  Object.assign(doc, { path, name, saved: content })
  void bw.setTitle(name)
  changed()
  return !isDirty()
}

/** Before anything that throws the text away. False if it must not be. */
async function confirmDiscard(what) {
  if (!isDirty()) return true
  const answer = await bw.alert(
    'Save changes to "' + doc.name + '" before ' + what + '?',
    'warn',
    ['Cancel', "Don't save", 'Save'],
  )
  return answer === 1 || (answer === 2 && (await save()))
}

/* --- boot ---------------------------------------------------------------- */

async function boot() {
  // What the desktop's own Save button runs when the window is closed.
  bw.onSave(save)
  // \`path\` is the document Tracker opened this window on, or null.
  const { path } = await bw.ready()
  adopt(null, UNTITLED, '')
  if (path) await load(path, path.split('/').pop())
  text.focus()
}

boot().catch((err) => bw.alert(String((err && err.message) || err), 'stop'))
`
}

/**
 * Write a new package directory.
 *
 * Returns what it wrote. Throws rather than exiting, so the caller owns the
 * process -- the same division `packDir` and `build` keep in build.mjs.
 */
export function scaffold(parent, slug, options = {}) {
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `"${slug}" is not a package directory name: lower case, digits and dashes, starting with a letter.`,
    )
  }

  const name = options.name || titleCase(slug)
  const id = options.id || defaultId(slug)
  const extensions = (options.extensions || []).map((e) => e.toLowerCase())
  for (const ext of extensions) {
    if (!ext.startsWith('.') || ext.length < 2 || /[\/\\.\s]/.test(ext.slice(1))) {
      throw new Error(`"${ext}" is not a file extension; write it as ".bpaint".`)
    }
  }

  const dir = join(parent, slug)
  const files = {
    'manifest.json': manifestFor({
      id,
      name,
      slug,
      publisher: options.publisher || 'Unknown',
      summary: options.summary || 'A BeanWeb application.',
      description: options.description || '',
      extensions,
    }),
    'main.js': entryFor({ name, extensions }),
    'icon.svg': ICON,
  }

  /*
   * `recursive: false` on purpose: an existing directory throws EEXIST and
   * nothing is written, so `init` over a package you already have cannot
   * overwrite its entry script. Creating the parent is fine.
   */
  mkdirSync(parent, { recursive: true })
  mkdirSync(dir)
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content)
  }

  return { dir, slug, id, name, extensions, files: Object.keys(files).sort() }
}

export { defaultId, titleCase }
