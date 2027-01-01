import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps'
import { launchApp } from '@/apps/registry'
import { Desktop } from '@/shell/Desktop'
import { factoryReset } from '@/lib/disk'
import { addDrive, driveRoots } from '@/lib/drives'
import { OPEN_POLICY, setPolicy } from '@/lib/policy'
import { kv, memoryBackend, setStorageBackend } from '@/lib/storage'
import { copyNode } from '@/lib/transfer'
import { saveDocument } from '@/lib/documents'
import { useDesktop } from '@/store/desktop'
import { countOwn, seenAt, useFs } from '@/store/fs'
import { useSettings } from '@/store/settings'
import { parseSession } from '@/pro/api'
import { drivesDirty, flushDrives, resetDrives, startDrives, useDrives } from '@/pro/drives'
import { installDrives } from '@/pro/installDrives'

/**
 * S3 drives in the desktop, against a fake of the server's routes. What a real
 * bucket does is tested with RustFS and MinIO in proserver/test/drives.test.mjs.
 */

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const fs = () => useFs.getState()
const alertText = () => $('.b-alert-text')?.textContent ?? ''
const button = (label: string, within = '.b-button') => $$<HTMLButtonElement>(within).find((b) => b.textContent === label || b.getAttribute('aria-label') === label)
const press = async (label: string) => {
  await waitFor(() => expect(button(label, '.b-alert-buttons .b-button')).toBeTruthy())
  fireEvent.click(button(label, '.b-alert-buttons .b-button')!)
}
const field = (label: string) => $$<HTMLLabelElement>('.drive .b-field').find((f) => f.textContent?.startsWith(label))!.querySelector('input')!
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } })

type File = { content?: string; etag: string; size?: number }
interface FakeDrive {
  id: string
  name: string
  mine: boolean
  writable: boolean
  settings?: Record<string, unknown>
  files: Map<string, File>
}
const SETTINGS = { endpoint: 'https://s3.test', region: 'us-east-1', bucket: 'b', prefix: '', pathStyle: true, readOnly: false, keyHint: '…1234' }

let drives: FakeDrive[]
let asked: { method: string; path: string; body: unknown; match: string | null }[]
let pages: number
let edits: number
/** Runs before the next answer to a request whose path has this in it. */
let meanwhile: { on: string; run: () => void } | null

const put = (d: FakeDrive, path: string, content: string) => d.files.set(path, { content, etag: `"e${++edits}"` })
const count = (method: string, part: string) => asked.filter((a) => a.method === method && a.path.includes(part)).length

function answer(method: string, url: string, init: RequestInit): [number, unknown] {
  const { pathname, searchParams } = new URL(url, 'http://x')
  const path = pathname.replace('/api/pro', '')
  const headers = new Headers(init.headers)
  const text = init.body as string | undefined
  const json = headers.get('Content-Type') === 'application/json' && text ? JSON.parse(text) : text
  asked.push({ method, path: path + (searchParams.get('path') ?? ''), body: json, match: headers.get('If-Match') ?? headers.get('If-None-Match') })
  if (path === '/drives') {
    if (method === 'GET') return [200, { drives: drives.map(({ files: _, ...d }) => d) }]
    if (method === 'DELETE') {
      drives = drives.filter((d) => !d.mine)
      return [200, {}]
    }
    const { accessKeyId: _a, secretAccessKey: _s, ...settings } = json
    drives.push({ id: 'new', name: json.name, mine: true, writable: true, settings: { ...settings, keyHint: '…9999' }, files: new Map() })
    return [200, { id: 'new', writes: 'safe' }]
  }
  if (path === '/drives/test') return json.bucket === 'nope' ? [502, { error: 'There is no bucket called "nope" there.' }] : [200, { writes: 'unsafe' }]
  const [, id, what] = /^\/drives\/([^/]+)(?:\/(\w+))?$/.exec(path)!
  const d = drives.find((x) => x.id === id)
  if (!d) return [404, { error: 'You have no such drive.' }]
  if (!what) {
    drives = drives.filter((x) => x !== d)
    return [200, {}]
  }
  const at = searchParams.get('path') ?? json?.path
  const file = d.files.get(at)
  const node = (p: string, f: File) => ({ path: p, kind: 'text', version: f.etag, size: f.size ?? f.content?.length, modified: 5 })
  const conflict = (): [number, unknown] => [409, { error: 'changed', conflict: { version: file?.etag ?? 0, by: null, kind: file ? 'text' : null } }]
  if (what === 'list') {
    const base = at === '/' ? '/' : `${at}/`
    const names = new Map<string, unknown>()
    for (const [p, f] of d.files) {
      if (!p.startsWith(base)) continue
      const [first, ...rest] = p.slice(base.length).split('/')
      names.set(first, rest.length ? { path: base + first, kind: 'dir', version: 0, modified: 0 } : node(p, f))
    }
    const all = [...names.values()]
    const from = Number(searchParams.get('token') ?? 0)
    const next = from + pages < all.length ? String(from + pages) : null
    return [200, { nodes: all.slice(from, from + pages), skipped: from ? 0 : 1, next }]
  }
  if (what === 'file' && method === 'GET') {
    if (!file) return [404, { error: 'There is no such file.' }]
    return file.content === undefined ? [415, { error: 'It is not text.' }] : [200, { node: { ...node(at, file), content: file.content } }]
  }
  const match = headers.get('If-Match')
  if (what === 'file') {
    if (match ? file?.etag !== match : file) return conflict()
    put(d, at, text!)
    return [200, { node: node(at, d.files.get(at)!) }]
  }
  if (what === 'node') {
    if (match && file?.etag !== match) return conflict()
    if (!match) return [409, { error: 'The folder is not empty.' }]
    d.files.delete(at)
    return [200, {}]
  }
  if (what === 'rename') {
    d.files.set(at.replace(/[^/]+$/, json.name), file!)
    d.files.delete(at)
    return [200, {}]
  }
  return [200, { node: { path: at, kind: 'dir', version: 0, modified: 7 } }]
}

beforeEach(() => {
  asked = []
  pages = 1000
  edits = 0
  meanwhile = null
  const org: FakeDrive = { id: 'org', name: 'files', mine: false, writable: true, files: new Map() }
  put(org, '/a.txt', 'first')
  put(org, '/reports/q1.txt', 'numbers')
  org.files.set('/photo.jpg', { etag: '"p"', size: 3 * 1024 * 1024 })
  drives = [org, { id: 'own', name: 'mine', mine: true, writable: true, settings: { ...SETTINGS, name: 'mine' }, files: new Map() }]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const [status, body] = answer(init.method ?? 'GET', url, init)
      if (meanwhile && url.includes(meanwhile.on)) {
        const { run } = meanwhile
        meanwhile = null
        run()
      }
      return new Response(JSON.stringify(body), { status })
    }),
  )
  setPolicy({ ...OPEN_POLICY, drives: true, allowOwnDrives: true })
  installDrives()
})
afterEach(() => {
  resetDrives()
  vi.unstubAllGlobals()
})

const start = () => act(() => startDrives({ own: true }))
const look = (path: string) => act(async () => void (await fs().openFolder(path)))
const load = (path: string) => act(async () => void (await fs().load(path)))
const tracker = (path: string) => {
  useSettings.setState({ trackerView: 'list' })
  render(<Desktop />)
  act(() => void launchApp('tracker', { path }))
}
// Home is open as well, from the start.
const files = () => $$('.tracker').find((t) => t.querySelector('.tracker-path')?.textContent?.startsWith('/files'))!
const rows = () => [...files().querySelectorAll('.tracker-table tbody tr')]
const row = (name: string) => rows().find((r) => r.textContent?.includes(name))!

describe('the policy', () => {
  it('has to say so for there to be any', () => {
    const session = (policy: object) => parseSession({ user: { name: 'ada' }, policy })!.policy
    expect(session({})).toMatchObject({ drives: false, allowOwnDrives: false })
    expect(session({ allowOwnDrives: true })).toMatchObject({ allowOwnDrives: false })
    expect(session({ drives: true, allowOwnDrives: true })).toMatchObject({ drives: true, allowOwnDrives: true })
  })
})

describe('a mounted drive', () => {
  it('is a folder in the root that is filled when it is opened', async () => {
    await start()
    expect(fs().list('/').map((n) => n.name)).toEqual(expect.arrayContaining(['boot', 'files', 'mine']))
    expect(fs().list('/files')).toEqual([])
    expect(count('GET', '/list')).toBe(0)
    pages = 1
    await look('/files')
    expect(fs().list('/files').map((n) => n.name).sort()).toEqual(['a.txt', 'photo.jpg', 'reports'])
    expect(fs().read('/files/a.txt')).toBeUndefined()
    await load('/files/a.txt')
    expect(fs().read('/files/a.txt')).toBe('first')
  })

  it("is never saved with the user's own disk, nor counted with it", async () => {
    setStorageBackend(memoryBackend())
    const own = countOwn(fs())
    await start()
    await look('/files')
    fs().write('/boot/home/mine.txt', 'x')
    await kv.flush()
    expect(kv.get('beanweb.fs.v1')).toContain('/boot/home/mine.txt')
    expect(kv.get('beanweb.fs.v1')).not.toContain('/files')
    expect(countOwn(fs())).toBe(own + 1)
  })

  it("moves the user's own folder of that name out of the way", async () => {
    fs().mkdir('/files')
    fs().write('/files/old.txt', 'kept')
    await start()
    expect(fs().read('/boot/home/files/old.txt')).toBe('kept')
    expect(fs().exists('/files/old.txt')).toBe(false)
  })

  it('goes away when the server no longer has it for this person', async () => {
    await start()
    await look('/files')
    drives = drives.filter((d) => d.id !== 'org')
    await look('/files')
    await waitFor(() => expect(driveRoots()).toEqual(['/mine']))
    expect(fs().exists('/files')).toBe(false)
  })

  it('does not put a newer version beside the text that was opened', async () => {
    await start()
    await look('/files')
    await load('/files/a.txt')
    const opened = seenAt('/files/a.txt')
    put(drives[0], '/a.txt', 'somebody else')
    await look('/files')
    expect(fs().read('/files/a.txt')).toBe('first')
    expect(seenAt('/files/a.txt')).toBe(opened)
    const saved = await fs().put('/files/a.txt', 'mine', opened)
    expect(saved).toMatchObject({ ok: false, conflict: { kind: 'text' } })
    expect(drives[0].files.get('/a.txt')!.content).toBe('somebody else')
  })

  it('keeps a file saved while the folder was being read', async () => {
    await start()
    meanwhile = { on: '/list', run: () => void fs().put('/files/new.txt', 'x') }
    await look('/files')
    expect(fs().exists('/files/new.txt')).toBe(true)
  })

  it('names what a change was based on, and nothing for a new file', async () => {
    await start()
    await look('/files')
    await act(async () => void (await fs().put('/files/b.txt', 'new')))
    expect(asked.at(-1)).toMatchObject({ method: 'PUT', match: '*' })
    act(() => void fs().remove('/files/b.txt', seenAt('/files/b.txt')))
    expect(drivesDirty()).toBe(true)
    await act(() => flushDrives())
    expect(fs().exists('/files/b.txt')).toBe(false)
    act(() => void fs().rename('/files/a.txt', 'c.txt'))
    await waitFor(() => expect(fs().exists('/files/c.txt')).toBe(true))
    expect(fs().exists('/files/a.txt')).toBe(false)
  })

  it('tells of a change that was refused, and keeps what is there', async () => {
    await start()
    await look('/files')
    render(<Desktop />)
    act(() => void fs().remove('/files/reports', 0))
    await waitFor(() => expect(alertText()).toContain('not empty'))
    expect(fs().exists('/files/reports')).toBe(true)
  })

  it("never lets a document from a drive that is gone land on the user's own disk", async () => {
    await start()
    await look('/files')
    await load('/files/a.txt')
    const version = seenAt('/files/a.txt')
    drives = []
    await act(() => useDrives.getState().refresh())
    render(<Desktop />)
    const saving = saveDocument('StyledEdit', '/files/a.txt', 'edited', version)
    await waitFor(() => expect(alertText()).toContain('no longer here'))
    await press('Cancel')
    expect(await saving).toBeNull()
    expect(fs().exists('/files/a.txt')).toBe(false)
  })

  it('nor one that was deleted there first, if the drive goes while that is asked about', async () => {
    await start()
    await look('/files')
    await load('/files/a.txt')
    render(<Desktop />)
    drives[0].files.delete('/a.txt')
    const saving = saveDocument('StyledEdit', '/files/a.txt', 'edited', seenAt('/files/a.txt'))
    await waitFor(() => expect(alertText()).toContain('no longer on'))
    drives = []
    await act(() => useDrives.getState().refresh())
    await press('Save It Again')
    await waitFor(() => expect(alertText()).toContain('no longer here'))
    await press('Cancel')
    expect(await saving).toBeNull()
    expect(fs().exists('/files/a.txt')).toBe(false)
  })

  it('shows the folder where a bucket has a file of the same name too', async () => {
    await start()
    const nodes = [
      { path: '/x', kind: 'text', version: '"1"', size: 1, modified: 5 },
      { path: '/x', kind: 'dir', version: 0, modified: 0 },
    ]
    // On a page each.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const second = url.includes('token=')
      return new Response(JSON.stringify({ nodes: [nodes[second ? 1 : 0]], skipped: 0, next: second ? null : 't' }))
    }))
    let opened
    await act(async () => void (opened = await fs().openFolder('/files')))
    expect(fs().nodes['/files/x'].kind).toBe('dir')
    expect(opened).toEqual({ note: '1 left out, as a folder has the same name' })
  })

  it('gives up on a folder whose pages never end', async () => {
    await start()
    const empty = vi.fn(async () => new Response(JSON.stringify({ nodes: [], skipped: 0, next: 't' })))
    vi.stubGlobal('fetch', empty)
    let opened
    await act(async () => void (opened = await fs().openFolder('/files')))
    expect(empty.mock.calls.length).toBeLessThan(50)
    expect(opened).toMatchObject({ note: expect.stringContaining('only the first') })
  })

  it('does not bring back a file that was deleted while it was being read', async () => {
    await start()
    await look('/files')
    let listing: Promise<unknown> | null = null
    meanwhile = {
      on: '/file?',
      run: () => {
        drives[0].files.delete('/a.txt')
        listing = fs().openFolder('/files')
      },
    }
    const real = fetch
    // The listing overtakes the text.
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const res = await real(url, init)
      if (url.includes('/file?')) await listing
      return res
    })
    let loaded
    await act(async () => void (loaded = await fs().load('/files/a.txt')))
    expect(loaded).toMatchObject({ ok: false })
    expect(fs().exists('/files/a.txt')).toBe(false)
  })
})

describe('in Tracker', () => {
  it('reads a folder that is opened, and a file before its app starts', async () => {
    await start()
    tracker('/files')
    await waitFor(() => expect(rows()).toHaveLength(3))
    // Said once the folder has been read, which is just after its files are there.
    await waitFor(() => expect(files().querySelector('.tracker-status')!.textContent).toContain('1 left out'))
    expect(row('photo.jpg').textContent).toContain('3.0 MiB')
    fireEvent.doubleClick(row('a.txt'))
    await waitFor(() => expect($$<HTMLTextAreaElement>('textarea').some((t) => t.value === 'first')).toBe(true))
  })

  it('offers to download what it cannot open', async () => {
    await start()
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      asked.push({ method: 'CLICK', path: this.getAttribute('href')!, body: null, match: null })
    })
    tracker('/files')
    await waitFor(() => expect(rows()).toHaveLength(3))
    const before = useDesktop.getState().order.length
    fireEvent.doubleClick(row('photo.jpg'))
    await waitFor(() => expect(alertText()).toContain('not text'))
    await press('Download')
    await waitFor(() => expect(asked.at(-1)!.path).toBe('/api/pro/drives/org/download?path=%2Fphoto.jpg'))
    expect(useDesktop.getState().order).toHaveLength(before)
    clicked.mockRestore()
  })

  it('will not rename a folder there, nor a drive', async () => {
    await start()
    tracker('/files')
    await waitFor(() => expect(rows()).toHaveLength(3))
    const rename = () => $$<HTMLButtonElement>('.b-menu-item').find((m) => m.textContent?.startsWith('Rename'))!
    fireEvent.contextMenu(row('reports'))
    expect(rename().disabled).toBe(true)
    fireEvent.contextMenu(row('a.txt'))
    expect(rename().disabled).toBe(false)
  })

  it('looks again when asked to', async () => {
    await start()
    tracker('/files')
    await waitFor(() => expect(rows()).toHaveLength(3))
    put(drives[0], '/later.txt', 'x')
    fireEvent.contextMenu(files().querySelector('.tracker-view')!)
    fireEvent.click($$('.b-menu-item').find((m) => m.textContent === 'Refresh')!)
    await waitFor(() => expect(rows()).toHaveLength(4))
  })
})

describe('a window on a folder', () => {
  it('looks again when its drive is replaced by another', async () => {
    await start()
    tracker('/files')
    await waitFor(() => expect(row('a.txt')).toBeTruthy())
    drives = drives.map((d) => (d.id === 'org' ? { ...d, writable: false } : d))
    await act(() => useDrives.getState().refresh())
    await waitFor(() => expect(row('a.txt')).toBeTruthy())
  })
})

describe('in Terminal', () => {
  const run = (line: string) => {
    const input = $<HTMLInputElement>('.term-input')!
    fireEvent.change(input, { target: { value: line } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }
  const out = () => $$('.term-line').map((l) => l.textContent).join('\n')

  it('walks a path nobody has looked along, one command after another', async () => {
    await start()
    render(<Desktop />)
    act(() => void launchApp('terminal'))
    run('cd /files/reports')
    run('ls')
    run('cat q1.txt')
    run('cat ../photo.jpg')
    run('pwd')
    await waitFor(() => expect(out()).toContain('/files/reports> pwd\n/files/reports'))
    expect(out()).toContain('/files/reports> ls\nq1.txt')
    expect(out()).toContain('cat q1.txt\nnumbers')
    expect(out()).toContain('It is not text. Try export.')
  })

  it('waits for what one command made before the next', async () => {
    await start()
    await look('/files')
    render(<Desktop />)
    act(() => void launchApp('terminal'))
    run('touch /files/new.txt')
    run('cat /files/new.txt')
    run('rm /files/a.txt')
    run('cat /files/a.txt')
    run('echo done')
    await waitFor(() => expect(out()).toContain('echo done\ndone'))
    expect(out()).not.toContain('new.txt: no such file')
    expect(out()).toContain('cat: /files/a.txt: no such file')
  })
})

describe('copying', () => {
  it('brings a folder home whole, and says what it left out', async () => {
    await start()
    render(<Desktop />)
    let to: string | null = null
    await act(async () => void (to = await copyNode('/files', '/boot/home')))
    expect(to).toBe('/boot/home/files')
    expect(fs().read('/boot/home/files/reports/q1.txt')).toBe('numbers')
    await waitFor(() => expect(alertText()).toContain('without "photo.jpg"'))
  })

  it('takes a file of the same name as another for a new one, even where nobody has looked', async () => {
    await start()
    fs().write('/boot/home/a.txt', 'from home')
    let to: string | null = null
    await act(async () => void (to = await copyNode('/boot/home/a.txt', '/files')))
    expect(to).toBe('/files/a 2.txt')
    expect(drives[0].files.get('/a.txt')!.content).toBe('first')
  })
})

describe("one's own drives", () => {
  const preferences = async () => {
    await start()
    render(<Desktop />)
    act(() => void launchApp('preferences'))
  }

  it('are added in Preferences, tested first, and mounted', async () => {
    await preferences()
    fireEvent.click(button('Add Drive…')!)
    await waitFor(() => expect($('.drive')).toBeTruthy())
    type('Name', 'boot')
    type('Endpoint', 'https://s3.test')
    type('Bucket', 'nope')
    fireEvent.click(button('Test Connection')!)
    await waitFor(() => expect($('.drive [role=alert]')?.textContent).toContain('already a "boot"'))
    type('Name', 'backup')
    fireEvent.click(button('Test Connection')!)
    await waitFor(() => expect($('.drive [role=alert]')?.textContent).toContain('no bucket'))
    type('Bucket', 'real')
    type('Access key ID', 'AKIDAKID9999')
    type('Secret access key', 'very secret')
    expect(field('Secret').type).toBe('password')
    fireEvent.click(button('Test Connection')!)
    await waitFor(() => expect($('.drive [role=status]')?.textContent).toContain('read only'))
    fireEvent.submit($('.drive')!)
    await waitFor(() => expect($('.drive')).toBeNull())
    expect(driveRoots()).toContain('/backup')
    expect(asked.find((a) => a.method === 'POST' && a.path === '/drives')!.body).toMatchObject({ name: 'backup', bucket: 'real', secretAccessKey: 'very secret' })
    // Nowhere but in that request.
    expect(JSON.stringify([useDrives.getState(), { ...localStorage }, useDesktop.getState()])).not.toContain('very secret')
  })

  it('can be changed though an organisation has taken the name', async () => {
    drives[1].name = 'files 2'
    drives[1].settings!.name = 'files'
    await preferences()
    fireEvent.click(button('Edit files 2')!)
    await waitFor(() => expect($('.drive')).toBeTruthy())
    type('Bucket', 'real')
    fireEvent.click(button('Test Connection')!)
    await waitFor(() => expect($('.drive [role=status]')?.textContent).toContain('Connected'))
  })

  it('show the end of a key and never the key, and leave it as it is when nothing is typed', async () => {
    await preferences()
    fireEvent.click(button('Edit mine')!)
    await waitFor(() => expect($('.drive')).toBeTruthy())
    expect(field('Access key ID').placeholder).toContain('…1234')
    expect(field('Access key ID').value + field('Secret').value).toBe('')
  })

  it('are removed after asking, and the bucket is left alone', async () => {
    await preferences()
    fireEvent.click(button('Remove mine')!)
    await waitFor(() => expect(alertText()).toContain('stays there'))
    await press('Remove')
    await waitFor(() => expect(driveRoots()).toEqual(['/files']))
    expect(button('Edit mine')).toBeUndefined()
  })

  it('ask before unsaved settings are lost', async () => {
    await preferences()
    act(() => addDrive.get()!())
    await waitFor(() => expect($('.drive')).toBeTruthy())
    type('Name', 'x')
    act(() => void useDesktop.getState().requestClose(useDesktop.getState().activeId!))
    await press('Cancel')
    expect($('.drive')).toBeTruthy()
  })

  it('are not offered to someone whose policy has none', async () => {
    setPolicy({ ...OPEN_POLICY, drives: true })
    installDrives()
    await act(() => startDrives({ own: false }))
    render(<Desktop />)
    act(() => void launchApp('preferences'))
    expect(button('Add Drive…')).toBeUndefined()
    expect(addDrive.get()).toBeNull()
  })

  it('are disconnected by a factory reset, and the organisation’s are not', async () => {
    await start()
    await act(async () => expect(await factoryReset()).toBeNull())
    expect(driveRoots()).toEqual(['/files'])
    vi.mocked(fetch).mockRejectedValueOnce(new Error('down'))
    await act(async () => expect(await factoryReset()).toContain('could not be disconnected'))
  })
})
