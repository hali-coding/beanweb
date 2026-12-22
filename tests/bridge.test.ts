import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  createBridge,
  isGuestMessage,
  packageRoot,
  resolveForPackage,
  resolveInPackage,
  type BridgeHost,
} from '@/lib/packages/bridge'
import { buildDocument, GUARD } from '@/lib/packages/document'
import { encodeText } from '@/lib/packages/archive'
import { MAX_MENUS, MAX_MENU_ITEMS, readMenus } from '@/lib/packages/menus'
import type { PackageManifest, Permission } from '@/lib/packages/types'

const PKG = 'com.example.beanpaint'

function fakeHost(): BridgeHost & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    setTitle: (t) => void calls.push(`setTitle:${t}`),
    close: () => void calls.push('close'),
    alert: async (kind, text) => {
      calls.push(`alert:${kind}:${text}`)
      return 0
    },
    readFile: (p) => {
      calls.push(`read:${p}`)
      return 'contents'
    },
    writeFile: (p, c) => void calls.push(`write:${p}:${c}`),
    listDir: (p) => {
      calls.push(`list:${p}`)
      return ['a.txt']
    },
    removeFile: (p) => {
      calls.push(`remove:${p}`)
      return true
    },
    openPanel: async (types) => {
      calls.push(`open:${types.join()}`)
      return null
    },
    savePanel: async (types, _refuse, name) => {
      calls.push(`save:${types.join()}:${name}`)
      return null
    },
    setMenus: (menus) => void calls.push(`menus:${JSON.stringify(menus)}`),
    popupMenu: async (items, x, y) => {
      calls.push(`popup:${x},${y}`)
      return items[0]?.id ?? null
    },
    pressed: () => void calls.push('pressed'),
    key: (key, shift) => void calls.push(`key:${key}:${shift}`),
    setDirty: (dirty, canSave) => void calls.push(`dirty:${dirty}:${canSave}`),
    discarded: () => void calls.push('discarded'),
    saving: (token) => void calls.push(`saving:${token}`),
    saved: (token, ok) => void calls.push(`saved:${token}:${ok}`),
  }
}

const bridge = (permissions: Permission[] = ['fs'], openPath?: string) => {
  const host = fakeHost()
  return { host, handle: createBridge({ pkgId: PKG, permissions, openPath }, host) }
}

describe('the package path jail', () => {
  it('resolves a plain name inside the package folder', () => {
    expect(resolveInPackage(PKG, 'notes.txt')).toBe(`${packageRoot(PKG)}/notes.txt`)
    expect(resolveInPackage(PKG, './a/b.txt')).toBe(`${packageRoot(PKG)}/a/b.txt`)
  })

  it('refuses everything that escapes', () => {
    for (const path of [
      '../../../boot/home/documents/secret.txt',
      '..',
      '/boot/home/documents/secret.txt',
      '/',
      '../' + PKG + '-evil/x',
    ]) {
      expect(resolveInPackage(PKG, path), path).toBeNull()
    }
  })

  it('refuses a path that is not a string', () => {
    expect(resolveInPackage(PKG, undefined)).toBeNull()
    expect(resolveInPackage(PKG, 42)).toBeNull()
    expect(resolveInPackage(PKG, '')).toBeNull()
  })
})

it('tells the package when a write was refused, as one to the shared drive can be', async () => {
  const { host, handle } = bridge()
  host.writeFile = async () => {
    throw new Error('The file was not saved.')
  }
  expect(await handle({ id: 1, verb: 'fs.write', path: 'a.txt', content: 'x' })).toEqual({
    id: 1, ok: false, error: 'The file was not saved.',
  })
})

describe('the opened document', () => {
  const DOC = '/boot/home/documents/logo.bicon'
  const ctx = { pkgId: PKG, permissions: ['fs'] as Permission[], openPath: DOC }

  it('is reachable by its exact path, though it is outside the folder', () => {
    expect(resolveInPackage(PKG, DOC)).toBeNull()
    expect(resolveForPackage(ctx, DOC)).toBe(DOC)
  })

  it('grants nothing else in the folder it happens to live in', () => {
    expect(resolveForPackage(ctx, '/boot/home/documents/secret.txt')).toBeNull()
    expect(resolveForPackage(ctx, '/boot/home/documents')).toBeNull()
    // No relative route to it either.
    expect(resolveForPackage(ctx, '../../documents/logo.bicon')).toBeNull()
  })

  it('grants nothing at all when the window was not opened on one', () => {
    expect(resolveForPackage({ pkgId: PKG, permissions: ['fs'] }, DOC)).toBeNull()
  })

  it('is reported by ready, so the guest knows to load it', async () => {
    const { handle } = bridge(['fs'], DOC)
    const reply = await handle({ id: 1, verb: 'ready' })
    expect(reply.value).toEqual({ pkgId: PKG, root: packageRoot(PKG), path: DOC })
  })

  it('is null on ready when there is none', async () => {
    const { handle } = bridge()
    expect((await handle({ id: 1, verb: 'ready' })).value).toMatchObject({ path: null })
  })

  it('can be read and written but not deleted', async () => {
    const { handle, host } = bridge(['fs'], DOC)
    expect((await handle({ id: 2, verb: 'fs.read', path: DOC })).ok).toBe(true)
    expect((await handle({ id: 3, verb: 'fs.write', path: DOC, content: 'x' })).ok).toBe(true)

    const removed = await handle({ id: 4, verb: 'fs.remove', path: DOC })
    expect(removed.ok).toBe(false)
    expect(removed.error).toMatch(/Cannot remove the opened document/)
    expect(host.calls).toEqual([`read:${DOC}`, `write:${DOC}:x`])
  })

  it('still needs the fs permission', async () => {
    const { handle } = bridge([], DOC)
    expect((await handle({ id: 5, verb: 'fs.read', path: DOC })).ok).toBe(false)
  })
})

describe('the bridge', () => {
  it('answers ready with the package root', async () => {
    const { handle } = bridge()
    const reply = await handle({ id: 1, verb: 'ready' })
    expect(reply).toEqual({
      id: 1,
      ok: true,
      value: { pkgId: PKG, root: packageRoot(PKG), path: null },
    })
  })

  it('refuses a verb it does not know', async () => {
    const { handle } = bridge()
    const reply = await handle({ id: 2, verb: 'eval' })
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(/not something a package can ask for/)
  })

  it('refuses filesystem verbs without the permission', async () => {
    const { handle, host } = bridge([])
    for (const verb of ['fs.read', 'fs.write', 'fs.list', 'fs.remove']) {
      const reply = await handle({ id: 3, verb, path: 'a.txt', content: 'x' })
      expect(reply.ok, verb).toBe(false)
      expect(reply.error).toMatch(/did not ask for filesystem access/)
    }
    expect(host.calls).toEqual([])
  })

  it('refuses a read that escapes the package folder', async () => {
    const { handle, host } = bridge()
    const reply = await handle({ id: 4, verb: 'fs.read', path: '../../documents/secret.txt' })
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(/outside the package folder/)
    // The important half: the host was never asked.
    expect(host.calls).toEqual([])
  })

  it('reads and writes inside the package folder', async () => {
    const { handle, host } = bridge()
    expect(await handle({ id: 5, verb: 'fs.read', path: 'notes.txt' })).toEqual({
      id: 5,
      ok: true,
      value: 'contents',
    })
    await handle({ id: 6, verb: 'fs.write', path: 'notes.txt', content: 'hi' })
    expect(host.calls).toEqual([
      `read:${packageRoot(PKG)}/notes.txt`,
      `write:${packageRoot(PKG)}/notes.txt:hi`,
    ])
  })

  it('will not let a package delete its own folder', async () => {
    const { handle } = bridge()
    const reply = await handle({ id: 7, verb: 'fs.remove', path: '.' })
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(/Cannot remove the package folder/)
  })

  it('caps a title rather than letting it push the chrome around', async () => {
    const { handle, host } = bridge()
    await handle({ id: 8, verb: 'setTitle', title: `  ${'x'.repeat(200)}  ` })
    expect(host.calls[0]).toBe(`setTitle:${'x'.repeat(64)}`)
  })

  it('does not throw when the host does', async () => {
    const host = fakeHost()
    host.readFile = () => {
      throw new Error('disk on fire')
    }
    const handle = createBridge({ pkgId: PKG, permissions: ['fs'] }, host)
    expect(await handle({ id: 9, verb: 'fs.read', path: 'a.txt' })).toEqual({
      id: 9,
      ok: false,
      error: 'disk on fire',
    })
  })

  it('passes a menu on as capped plain text, dropping what is not an item', async () => {
    const { host, handle } = bridge([])
    await handle({
      id: 1,
      verb: 'menu.set',
      menus: [
        {
          title: 'File\u202e\n',
          items: [
            { id: 'a', label: 'x'.repeat(500), shortcut: 'Alt+S', checked: 'yes', onSelect: 'evil' },
            { id: 'b' },
            { label: 'no id' },
            { separator: true, label: 'ignored' },
            null,
          ],
        },
        { title: 7, items: [{ id: 'c', label: 'c' }] },
        { title: 'Empty', items: [] },
        'nonsense',
      ],
    })
    expect(JSON.parse(host.calls[0].slice('menus:'.length))).toEqual([
      { title: 'File', items: [{ id: 'a', label: 'x'.repeat(64), shortcut: 'Alt+S' }, { separator: true }] },
    ])
  })

  it('caps how many menus and items a package can have', () => {
    const items = Array.from({ length: 500 }, (_, i) => ({ id: `${i}`, label: `${i}` }))
    const menus = readMenus(Array.from({ length: 50 }, () => ({ title: 'M', items })))
    expect(menus).toHaveLength(MAX_MENUS)
    expect(menus[0].items).toHaveLength(MAX_MENU_ITEMS)
  })

  it('answers a menu that has nothing to pick without opening it', async () => {
    const { host, handle } = bridge([])
    expect(await handle({ id: 1, verb: 'menu.popup', items: [{ separator: true }] })).toEqual({ id: 1, ok: true, value: null })
    expect(host.calls).toEqual([])
    await handle({ id: 2, verb: 'menu.popup', items: [{ id: 'a', label: 'A' }], x: NaN, y: 9 })
    expect(host.calls).toEqual(['popup:0,9'])
  })

  it('takes only the desktop\'s own keys from a frame', async () => {
    const { host, handle } = bridge([])
    expect((await handle({ id: 1, verb: 'window.key', key: 'q' })).ok).toBe(false)
    await handle({ id: 2, verb: 'window.key', key: 'w' })
    expect(host.calls).toEqual(['key:w:false'])
  })

  it('recognises only well-formed messages', () => {
    expect(isGuestMessage({ id: 1, verb: 'ready' })).toBe(true)
    expect(isGuestMessage({ verb: 'ready' })).toBe(false)
    expect(isGuestMessage({ id: '1', verb: 'ready' })).toBe(false)
    expect(isGuestMessage(null)).toBe(false)
    expect(isGuestMessage('ready')).toBe(false)
  })
})

describe('files the user picks', () => {
  const PICKED = '/boot/home/drawings/a.svg'
  const picking = (path: string | null, permissions: Permission[] = ['documents']) => {
    const host = fakeHost()
    host.openPanel = async () => path
    host.savePanel = async () => path
    const granted = new Set<string>()
    const ctx = { pkgId: PKG, permissions, documents: ['.svg', '.bicon'], granted }
    const handle = createBridge(ctx, host)
    let id = 0
    return { host, granted, ask: (verb: string, args = {}) => handle({ id: ++id, verb, ...args }) }
  }

  it('can be read and written once picked, with no permission for a folder', async () => {
    const { host, ask } = picking(PICKED)
    expect((await ask('fs.read', { path: PICKED })).ok).toBe(false)
    expect((await ask('documents.open')).value).toEqual({ path: PICKED, name: 'a.svg' })
    expect((await ask('fs.read', { path: PICKED })).value).toBe('contents')
    expect((await ask('fs.write', { path: PICKED, content: 'x' })).ok).toBe(true)
    expect(host.calls).toEqual([`read:${PICKED}`, `write:${PICKED}:x`])
  })

  it('says nothing of the files beside it, by any route', async () => {
    const { host, ask } = picking(PICKED, ['documents', 'fs'])
    await ask('documents.open')
    for (const path of [
      '/boot/home/drawings/b.svg',
      '/boot/home/drawings',
      '/boot/home/drawings/../drawings/a.svg',
      '/boot/home/drawings/./a.svg',
      '/boot/home/drawings//a.svg',
      'a.svg',
    ]) {
      const read = await ask('fs.read', { path })
      if (read.ok) expect(host.calls.at(-1), path).toBe(`read:${packageRoot(PKG)}/a.svg`)
    }
    expect((await ask('fs.list', { path: '/boot/home/drawings' })).ok).toBe(false)
    expect((await ask('fs.list', { path: PICKED })).ok).toBe(false)
    expect((await ask('fs.remove', { path: PICKED })).ok).toBe(false)
  })

  it('must be of a type the user was told about, whatever the panel answers', async () => {
    for (const path of [
      '/boot/home/documents/secret.txt',
      '/boot/home/documents/.svg',
      '/boot/home/documents/a.svg.txt',
      '/boot/home/documents/../a.svg',
      'a.svg',
    ]) {
      const { granted, ask } = picking(path)
      expect((await ask('documents.open')).ok, path).toBe(false)
      expect((await ask('documents.save')).ok, path).toBe(false)
      expect(granted.size).toBe(0)
      expect((await ask('fs.read', { path })).ok).toBe(false)
    }
  })

  it('cannot be in another package\'s folder, though its own is fine', async () => {
    const theirs = picking('/boot/home/packages/com.example.other/a.svg')
    expect((await theirs.ask('documents.open')).error).toContain('another application')
    expect(theirs.granted.size).toBe(0)
    const mine = picking(`${packageRoot(PKG)}/a.svg`)
    expect((await mine.ask('documents.open')).ok).toBe(true)
  })

  it('needs the permission, and grants nothing when cancelled', async () => {
    const without = picking(PICKED, ['fs'])
    expect((await without.ask('documents.open')).ok).toBe(false)
    expect((await without.ask('fs.read', { path: PICKED })).ok).toBe(false)
    const cancelled = picking(null)
    expect(await cancelled.ask('documents.open')).toMatchObject({ ok: true, value: null })
    expect(cancelled.granted.size).toBe(0)
  })

  it('can be narrowed to some of its types, and not widened', async () => {
    const { host, ask } = picking(PICKED)
    const seen: unknown[] = []
    host.openPanel = async (types) => (seen.push([...types]), PICKED)
    expect((await ask('documents.open', { types: ['.svg', '.txt'] })).ok).toBe(true)
    expect(seen).toEqual([['.svg']])
    // Picked something else all the same: held to what was asked for.
    expect((await ask('documents.open', { types: ['.bicon'] })).ok).toBe(false)
    expect((await ask('documents.open', { types: ['.txt'] })).error).toContain('not installed to open')
    expect(seen).toHaveLength(2)
  })

  it('covers the document the window was opened on', async () => {
    const opened = '/boot/home/documents/a.bicon'
    const run = (permissions: Permission[]) =>
      createBridge({ pkgId: PKG, permissions, openPath: opened, documents: ['.bicon'] }, fakeHost())({ id: 1, verb: 'fs.read', path: opened })
    expect((await run(['documents'])).ok).toBe(true)
    expect((await run([])).ok).toBe(false)
  })

  it('opens one panel at a time', async () => {
    const { host, ask } = picking(PICKED)
    let answer: (p: string | null) => void = () => undefined
    host.openPanel = () => new Promise((r) => (answer = r))
    const first = ask('documents.open')
    expect((await ask('documents.save')).error).toContain('already open')
    answer(null)
    expect((await first).ok).toBe(true)
    expect((await ask('documents.save')).ok).toBe(true)
  })

  it('takes a suggested name, never a path', async () => {
    const host = fakeHost()
    const handle = createBridge({ pkgId: PKG, permissions: ['documents'], documents: ['.svg'], granted: new Set() }, host)
    await handle({ id: 1, verb: 'documents.save', name: '../../etc/x.svg' })
    expect(host.calls).toEqual(['save:.svg:....etcx.svg'])
  })
})

describe('the guest document', () => {
  const manifest: PackageManifest = {
    format: 1,
    id: PKG,
    name: 'Bean Paint',
    version: '1.0.0',
    kind: 'sandboxed',
    entry: 'main.js',
    window: { defaultW: 400, defaultH: 300 },
    permissions: [],
  }

  it('carries a CSP that denies by default and blocks the network', () => {
    const doc = buildDocument(manifest, { 'main.js': encodeText('1') })
    expect(doc).toContain("default-src 'none'")
    expect(doc).toContain("connect-src 'none'")
  })

  it('gives the desktop\'s own stylesheets and theme to a package written for them', () => {
    const files = { 'main.js': encodeText('mine()') }
    const doc = buildDocument({ ...manifest, format: 2 }, files, 'dark')
    expect(doc).toContain('<html data-theme="dark">')
    expect(doc).toContain('--panel:            #d8d8d8')
    expect(doc).toContain('.b-button--default')
    expect(doc.indexOf('bw.ui =')).toBeLessThan(doc.indexOf('mine()'))
    // Exactly two scripts: nothing in the kit closes the element it is in.
    expect(doc.match(/<\/script>/g)).toHaveLength(2)
    expect(doc.match(/<\/style>/g)).toHaveLength(1)

    // And the first of them runs: two files put end to end have to stay two.
    const script = doc.slice(doc.indexOf('<script>') + 8, doc.indexOf('</script>'))
    new Function('parent', script)({ postMessage: () => undefined })
    expect((window as unknown as { bw: { ui: { button: unknown } } }).bw.ui.button).toBeTypeOf('function')

    const older = buildDocument(manifest, files, 'dark')
    expect(older).not.toContain('data-theme')
    expect(older).not.toContain('--panel:')
  })

  /** Every script in a document, and whether its policy lets it run. */
  const scriptsOf = (html: string) => {
    const page = new DOMParser().parseFromString(html, 'text/html')
    const policy = page.querySelector('meta[http-equiv]')!.getAttribute('content')!
    return [...page.querySelectorAll('script')].map((el) => ({
      text: el.textContent!,
      runs: policy.includes(`'sha256-${createHash('sha256').update(el.textContent!).digest('base64')}'`),
    }))
  }

  it('lets only its own scripts run, and has each of them drop WebRTC first', () => {
    // A frame inside the package's inherits the policy and has a constructor of
    // its own, so one script without the guard would be a way out.
    const files = {
      'main.js': encodeText('one()\r\ntwo("</script>")\r\n// \u00e9\u{1f600}'),
      'index.html': encodeText('<p>hi</p>\r\n<script>\r\nthree()\r\n</script><script type="text/javascript">"use strict";four()</script><script type="module">five()</script><script type="application/json">{"a":1}</script>'),
    }
    for (const format of [1, 2]) {
      const html = buildDocument({ ...manifest, format }, files)
      expect(html).not.toMatch(/script-src[^;]*unsafe/)
      const scripts = scriptsOf(html)
      expect(scripts).toHaveLength(6)
      const data = scripts.filter((s) => !s.runs)
      expect(data.map((s) => s.text)).toEqual(['five()', '{"a":1}'])
      for (const s of scripts) if (s.runs) expect(s.text.replace(/^'use strict';/, '').startsWith(GUARD)).toBe(true)
      expect(scripts.filter((s) => s.text.startsWith("'use strict';"))).toHaveLength(1)
      expect(html.match(/'sha256-/g)).toHaveLength(4)
    }
  })

  it('keeps a strict script strict, whatever comments come first', () => {
    const entry = (source: string) => scriptsOf(buildDocument(manifest, { 'main.js': encodeText(source) })).at(-1)!
    const slashes = '/'.repeat(5000)
    const strict = [`${slashes}\n/* a *//* b */\n'use strict'\ngo()`, '"use strict";go()']
    for (const source of strict) expect(entry(source).text.startsWith(`'use strict';${GUARD}`)).toBe(true)
    for (const source of [`${slashes}\ngo()`, "/* 'use strict' */ go()", "go('use strict')"]) {
      expect(entry(source).text.startsWith(GUARD)).toBe(true)
      expect(entry(source).runs).toBe(true)
    }
  })

  it('stops a script whose guard did not work', () => {
    const w: Record<string, unknown> = { RTCPeerConnection: 1, webkitRTCPeerConnection: 1 }
    new Function(GUARD).call(w)
    expect(w).toEqual({})
    const stuck = Object.defineProperty({}, 'RTCPeerConnection', { value: 1 })
    expect(() => new Function(GUARD).call(stuck)).toThrow()
    // Replayed as a module, where `this` is undefined and names can be shadowed.
    expect(() => new Function(`'use strict';${GUARD};function window(){}`).call(undefined)).toThrow()
  })

  it('puts the shim in before the package script', () => {
    const doc = buildDocument(manifest, { 'main.js': encodeText('window.bw.close()') })
    expect(doc.indexOf('window.bw =')).toBeLessThan(doc.indexOf('window.bw.close()'))
  })

  it('does not let a package end the script block early', () => {
    // A literal </script> in the source would otherwise close the element and
    // spill the rest of the program into the document as markup.
    const doc = buildDocument(manifest, {
      'main.js': encodeText('var s = "</script><img src=x onerror=alert(1)>"'),
    })
    expect(doc).not.toContain('</script><img')
    expect(doc).toContain('<\\/script>')
  })

  it('runs the package script inside the body, not the head', () => {
    // A package whose first line touches document.body must find one. The
    // script has to come after <body>, or the parser leaves it in the head.
    const doc = buildDocument(manifest, { 'main.js': encodeText('document.body.x = 1') })
    expect(doc.indexOf('<body>')).toBeLessThan(doc.indexOf('document.body.x'))
    expect(doc.indexOf('</head>')).toBeLessThan(doc.indexOf('<body>'))
  })

  it('reports a missing entry rather than building a broken page', () => {
    expect(buildDocument(manifest, {})).toContain('has no "main.js"')
  })
})

it('is on a page that lets no frame leave for an address', () => {
  // A sandboxed frame may navigate itself, with what it has read in the URL.
  // Only the page around it can say no; jsdom enforces none of this.
  const page = readFileSync(join(__dirname, '..', 'index.html'), 'utf8')
  expect(page).toContain(`http-equiv="Content-Security-Policy" content="frame-src 'none'"`)
})
