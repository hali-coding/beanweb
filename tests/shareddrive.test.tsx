import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps'
import { launchApp } from '@/apps/registry'
import { Desktop } from '@/shell/Desktop'
import { factoryReset } from '@/lib/disk'
import { kv, memoryBackend, setStorageBackend } from '@/lib/storage'
import { setSharedDrive, type SharedNode } from '@/lib/sharedDrive'
import { copyNode, importFiles } from '@/lib/transfer'
import { useDesktop } from '@/store/desktop'
import { saveDocument } from '@/lib/documents'
import { useFs } from '@/store/fs'
import { useSettings } from '@/store/settings'
import { parseSession, type SharedAnswer, type SharedChanges } from '@/pro/api'
import { sharedDrive, type ProSharedDrive, type SharedApi } from '@/pro/sharedDrive'

/**
 * The shared drive in the desktop: what the filesystem shows of it, and what an
 * editor does when someone else got there first. The server's own rules are
 * tested against Postgres in proserver/test/shared.test.mjs; `server` here
 * follows them closely enough to be somebody else's desktop.
 */

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const fs = () => useFs.getState()
const titles = () => $$('.b-window-title').map((n) => n.textContent)
const alertText = () => $('.b-alert-text')?.textContent ?? ''
const press = async (label: string) => {
  await waitFor(() => expect($$('.b-alert-buttons .b-button').some((b) => b.textContent === label)).toBe(true))
  fireEvent.click($$('.b-alert-buttons .b-button').find((b) => b.textContent === label)!)
}
const menuItems = () => $$<HTMLButtonElement>('.b-menu-item')
const menuItem = (label: string) => menuItems().find((n) => n.textContent?.trim().startsWith(label))

type Row = SharedNode & { version: number; by: string }

function server() {
  let writable = true
  const rows = new Map<string, Row & { gone?: boolean }>()
  let revision = 0
  const live = (p: string) => (rows.get(p)?.gone ? undefined : rows.get(p))
  const ok = <T,>(value: T): SharedAnswer<T> => ({ ok: true, value })
  const conflict = (n?: SharedNode): SharedAnswer<never> => ({
    ok: false, status: 409, message: 'changed by someone else', conflict: { version: n?.version ?? 0, by: n?.by ?? null, kind: n?.kind ?? null },
  })
  const put = (path: string, kind: 'dir' | 'text', content: string | undefined, by: string) => {
    const node: Row = { path, kind, content, version: ++revision, by, modified: revision }
    rows.set(path, node)
    return node
  }
  const api = (by: string): SharedApi => ({
    read: async (since: number) => {
      const complete = since > revision
      const hit = [...rows.values()].filter((n) => n.version > (complete ? 0 : since))
      const removed = complete ? [] : hit.filter((n) => n.gone).map((n) => n.path)
      return ok<SharedChanges>({ revision, complete, nodes: hit.filter((n) => !n.gone), removed, writable })
    },
    write: async (path, content, version) => {
      const there = live(path)
      return there?.kind !== 'dir' && (there?.version ?? 0) === version ? ok({ node: put(path, 'text', content, by) }) : conflict(there)
    },
    mkdir: async (path) => (live(path) ? conflict(live(path)) : ok({ node: put(path, 'dir', undefined, by) })),
    rename: async (path, name) => {
      const n = live(path)!
      rows.set(path, { ...n, version: ++revision, gone: true })
      put(path.replace(/[^/]+$/, name), n.kind, n.content, n.by)
      return ok({})
    },
    remove: async (path, seen) => {
      const inside = [...rows.values()].filter((n) => !n.gone && (n.path === path || n.path.startsWith(`${path}/`)))
      const newer = inside.find((n) => n.version > seen)
      if (newer) return conflict(newer)
      revision += 1
      for (const n of inside) rows.set(n.path, { ...n, version: revision, gone: true })
      return ok({})
    },
  })
  return { api, live, put, allow: (w: boolean) => void (writable = w), get revision() { return revision } }
}

let srv: ReturnType<typeof server>
let drive: ProSharedDrive
let said: string[]

async function mount({ writable = true, api = srv.api('Ada') } = {}) {
  srv.allow(writable)
  const first = await srv.api('Ada').read(0)
  if (!first.ok) throw new Error('unreachable')
  drive = sharedDrive(first.value, { api, onFailure: (m) => said.push(m) })
  act(() => setSharedDrive(drive))
}
const poll = () => act(() => drive.poll())

const tracker = (path: string) => {
  useSettings.setState({ trackerView: 'list' })
  render(<Desktop />)
  act(() => void launchApp('tracker', { path }))
}

beforeEach(() => {
  srv = server()
  said = []
  srv.put('/Plans', 'dir', undefined, 'Bea')
  srv.put('/Plans/q1.txt', 'text', 'first', 'Bea')
})

describe('the mount', () => {
  it('is not there without a drive, and a policy has to name it', () => {
    expect(fs().exists('/shared')).toBe(false)
    const session = (policy: object) => parseSession({ user: { name: 'ada' }, policy })!.policy.sharedDrive
    expect(session({})).toBe('none')
    expect(session({ sharedDrive: 'everything' })).toBe('none')
    expect(session({ sharedDrive: 'read' })).toBe('read')
  })

  it("shows the drive's files, and what others do to them", async () => {
    await mount()
    expect(fs().list('/').map((n) => n.name)).toContain('shared')
    expect(fs().read('/shared/Plans/q1.txt')).toBe('first')
    srv.put('/Plans/q2.txt', 'text', 'second', 'Bea')
    await srv.api('Bea').remove('/Plans/q1.txt', 99)
    await poll()
    expect(fs().list('/shared/Plans').map((n) => [n.name, n.by])).toEqual([['q2.txt', 'Bea']])
  })

  it("never saves the drive with the user's own disk", async () => {
    const mem = memoryBackend()
    setStorageBackend(mem)
    await mount()
    fs().write('/boot/home/mine.txt', 'mine')
    await kv.flush()
    const disk = Object.keys(JSON.parse(mem.get('beanweb.fs.v1')!))
    expect(disk).toContain('/boot/home/mine.txt')
    expect(disk.filter((p) => p.startsWith('/shared'))).toEqual([])
  })

  it('moves a folder the user already had there into their home', async () => {
    fs().mkdir('/shared')
    fs().write('/shared/old.txt', 'kept')
    fs().mkdir('/boot/home/shared')
    await mount()
    expect(fs().read('/boot/home/shared 2/old.txt')).toBe('kept')
    expect(fs().exists('/shared/old.txt')).toBe(false)
  })

  it('cannot be deleted or renamed, and survives a factory reset', async () => {
    await mount()
    expect(fs().remove('/shared')).toBe(false)
    expect(fs().rename('/shared', 'mine')).toBe(false)
    await act(() => factoryReset())
    expect(fs().read('/shared/Plans/q1.txt')).toBe('first')
    expect(srv.live('/Plans/q1.txt')).toBeTruthy()
  })
})

describe('the drive', () => {
  it('does not skip what others did between a poll and our own change', async () => {
    await mount()
    srv.put('/theirs.txt', 'text', 'b', 'Bea')
    await act(async () => void (await fs().put('/shared/ours.txt', 'a')))
    expect(fs().read('/shared/ours.txt')).toBe('a')
    expect(fs().read('/shared/theirs.txt')).toBe('b')
  })

  it('refuses to delete a folder someone has just added to, and says who', async () => {
    await mount()
    srv.put('/Plans/new.txt', 'text', 'x', 'Bea')
    fs().remove('/shared/Plans')
    await waitFor(() => expect(said[0]).toMatch(/"Plans" was not deleted: Bea/))
    expect(srv.live('/Plans/new.txt')).toBeTruthy()
    expect(fs().exists('/shared/Plans/new.txt')).toBe(true)
  })

  it('says when it cannot be reached, and stops asking once the session is over', async () => {
    const api = srv.api('Ada')
    await mount({ api })
    const read = vi.spyOn(api, 'read').mockResolvedValueOnce({ ok: false, status: 0, message: 'down' })
    await poll()
    expect(fs().shared?.problem).toBe('Not connected to the server')
    await poll()
    expect(fs().shared?.problem).toBeNull()
    read.mockResolvedValueOnce({ ok: false, status: 401, message: 'Your session has ended.' })
    await poll()
    const asked = read.mock.calls.length
    await poll()
    expect(read.mock.calls.length).toBe(asked)
    expect(fs().shared?.problem).toBe('Your session has ended.')
  })

  it('starts over when the server has gone back to an older revision', async () => {
    await mount()
    srv = server()
    srv.put('/restored.txt', 'text', 'r', 'Bea')
    const first = await srv.api('Ada').read(0)
    drive = sharedDrive(
      { revision: 500, nodes: [{ path: '/lost.txt', kind: 'text', content: '', version: 500, by: 'Bea', modified: 1 }], removed: [], complete: true, writable: true },
      { api: srv.api('Ada'), onFailure: () => {} },
    )
    act(() => setSharedDrive(drive))
    await poll()
    expect(first.ok).toBe(true)
    expect(fs().list('/shared').map((n) => n.name)).toEqual(['restored.txt'])
  })

  it('holds a log out until a change is through, and fails it if it was refused', async () => {
    const api = srv.api('Ada')
    await mount({ api })
    void fs().put('/shared/late.txt', 'x')
    expect(drive.dirty()).toBe(true)
    await act(() => drive.flush())
    expect(srv.live('/late.txt')).toBeTruthy()
    api.write = async () => ({ ok: false, status: 413, message: 'The shared drive is full.' })
    fs().write('/shared/more.txt', 'x')
    await expect(drive.flush()).rejects.toThrow('full')
    await waitFor(() => expect(said).toEqual(['The shared drive is full.']))
  })
})

describe('an editor on the shared drive', () => {
  const open = async () => {
    render(<Desktop />)
    act(() => void launchApp('styledit', { path: '/shared/Plans/q1.txt' }))
    await waitFor(() => expect($<HTMLTextAreaElement>('.sedit-area')?.value).toBe('first'))
  }
  const type = (value: string) => fireEvent.change($('.sedit-area')!, { target: { value } })
  const save = () => fireEvent.keyDown($('.sedit-area')!, { key: 's', altKey: true })

  it('saves, and can save again', async () => {
    await mount()
    await open()
    type('two')
    save()
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('two'))
    await waitFor(() => expect(titles()).toContain('q1.txt'))
    type('three')
    save()
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('three'))
    expect($('.b-alert')).toBeNull()
  })

  it('two quick saves are not a conflict with oneself', async () => {
    await mount()
    await open()
    type('two')
    save()
    type('three')
    save()
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('three'))
    await waitFor(() => expect(titles()).toContain('q1.txt'))
    expect($('.b-alert')).toBeNull()
  })

  it('asks before replacing what someone else saved, even after a poll brought it in', async () => {
    await mount()
    await open()
    type('mine')
    srv.put('/Plans/q1.txt', 'text', 'theirs', 'Bea')
    await poll()
    expect($<HTMLTextAreaElement>('.sedit-area')!.value).toBe('mine')
    expect($('.sedit-status')!.textContent).toContain('Bea has changed this file')
    save()
    await waitFor(() => expect(alertText()).toContain('Bea changed "q1.txt"'))
    await press('Cancel')
    expect(srv.live('/Plans/q1.txt')?.content).toBe('theirs')
    expect(titles()).toContain('q1.txt *')
    save()
    await press('Replace')
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('mine'))
  })

  it('keeps both when asked to', async () => {
    await mount()
    await open()
    type('mine')
    srv.put('/Plans/q1.txt', 'text', 'theirs', 'Bea')
    save()
    await press('Save a Copy')
    await waitFor(() => expect($<HTMLInputElement>('#savepanel-name-field')?.value).toBe('q1 2.txt'))
    fireEvent.click($$('.savepanel-buttons .b-button')[1])
    await waitFor(() => expect(srv.live('/Plans/q1 2.txt')?.content).toBe('mine'))
    expect(srv.live('/Plans/q1.txt')?.content).toBe('theirs')
    await waitFor(() => expect(titles()).toContain('q1 2.txt'))
  })

  it('offers to put back a file someone deleted', async () => {
    await mount()
    await open()
    type('mine')
    await srv.api('Bea').remove('/Plans/q1.txt', 99)
    await poll()
    save()
    await press('Save It Again')
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('mine'))
  })

  it('follows others while nothing here is unsaved', async () => {
    await mount()
    await open()
    srv.put('/Plans/q1.txt', 'text', 'theirs', 'Bea')
    await poll()
    await waitFor(() => expect($<HTMLTextAreaElement>('.sedit-area')!.value).toBe('theirs'))
    expect(titles()).toContain('q1.txt')
  })

  it('keeps what was typed while a save was away, and does not close over it', async () => {
    const api = srv.api('Ada')
    const write = api.write
    let let_go = () => {}
    api.write = async (...a) => {
      await new Promise<void>((r) => (let_go = r))
      return write(...a)
    }
    await mount({ api })
    await open()
    type('two')
    save()
    await act(async () => {})
    type('two and more')
    await act(async () => let_go())
    await waitFor(() => expect(srv.live('/Plans/q1.txt')?.content).toBe('two'))
    await act(async () => {})
    expect($<HTMLTextAreaElement>('.sedit-area')!.value).toBe('two and more')
    expect(titles()).toContain('q1.txt *')
  })

  it('stays open and unsaved when the server does not take it', async () => {
    const api = srv.api('Ada')
    api.write = async () => ({ ok: false, status: 0, message: 'The BeanWeb server could not be reached.' })
    await mount({ api })
    await open()
    type('two')
    act(() => void useDesktop.getState().requestClose(useDesktop.getState().activeId!))
    await press('Save')
    await waitFor(() => expect(alertText()).toContain('could not be reached'))
    await press('OK')
    expect(titles()).toContain('q1.txt *')
  })

  it('offers a copy when the drive is read-only', async () => {
    await mount({ writable: false })
    await open()
    type('mine')
    save()
    await waitFor(() => expect(alertText()).toContain('which you cannot change'))
    await press('Save a Copy')
    await waitFor(() => expect($('.savepanel-dir')?.textContent).toBe('/boot/home/documents'))
  })
})

describe('when the drive is taken away', () => {
  it('clears the files, and keeps what an editor holds', async () => {
    const api = srv.api('Ada')
    await mount({ api })
    render(<Desktop />)
    act(() => void launchApp('styledit', { path: '/shared/Plans/q1.txt' }))
    await waitFor(() => expect($<HTMLTextAreaElement>('.sedit-area')?.value).toBe('first'))
    fireEvent.change($('.sedit-area')!, { target: { value: 'mine' } })
    api.read = async () => ({ ok: false, status: 403, message: 'Your account has no shared drive.' })
    await poll()
    expect(fs().list('/shared')).toEqual([])
    expect(fs().shared).toEqual({ writable: false, problem: 'Your account has no shared drive.' })
    expect($<HTMLTextAreaElement>('.sedit-area')!.value).toBe('mine')
    // Not into a /shared of the user's own.
    fireEvent.keyDown($('.sedit-area')!, { key: 's', altKey: true })
    await press('Save a Copy')
    await waitFor(() => expect($('.savepanel-dir')?.textContent).toBe('/boot/home/documents'))
    expect(fs().exists('/shared/Plans/q1.txt')).toBe(false)
  })
})

describe('when someone else gets there first', () => {
  it('does not delete what changed while the question was open', async () => {
    await mount()
    tracker('/shared')
    fireEvent.contextMenu($$('.tracker-table tbody tr').find((r) => r.querySelector('.tracker-cell-name')?.textContent === 'Plans')!)
    fireEvent.click(menuItem('Move to Trash')!)
    await waitFor(() => expect(alertText()).toContain('for everyone'))
    srv.put('/Plans/q1.txt', 'text', 'much better', 'Bea')
    await poll()
    await press('Delete')
    await waitFor(() => expect(said.join()).toContain('Bea has just changed it'))
    expect(srv.live('/Plans/q1.txt')?.content).toBe('much better')
  })

  it('offers no Replace when a folder has the name', async () => {
    await mount()
    render(<Desktop />)
    srv.put('/new.txt', 'dir', undefined, 'Bea')
    const saved = saveDocument('StyledEdit', '/shared/new.txt', 'mine', 0)
    await waitFor(() => expect(alertText()).toContain('is now a folder, made by Bea'))
    expect($$('.b-alert-buttons .b-button').map((b) => b.textContent)).toEqual(['Cancel', 'Save a Copy'])
    await press('Cancel')
    expect(await saved).toBeNull()
  })

  it('offers Documents for the copy when the folder it was in is now a file', async () => {
    await mount()
    render(<Desktop />)
    await srv.api('Bea').remove('/Plans', 99)
    srv.put('/Plans', 'text', 'a file now', 'Bea')
    void saveDocument('StyledEdit', '/shared/Plans/q1.txt', 'mine', 2)
    await press('Save a Copy')
    await waitFor(() => expect($('.savepanel-dir')?.textContent).toBe('/boot/home/documents'))
  })

  it('does not open an editor on a folder', async () => {
    await mount()
    render(<Desktop />)
    act(() => void launchApp('terminal'))
    await waitFor(() => expect($('.term-input')).toBeTruthy())
    const before = titles().length
    srv.put('/draft', 'dir', undefined, 'Bea')
    fireEvent.change($('.term-input')!, { target: { value: 'edit /shared/draft' } })
    fireEvent.keyDown($('.term-input')!, { key: 'Enter' })
    await waitFor(() => expect($('.b-window-layer')!.textContent).toContain('edit: draft: is a directory'))
    expect(titles().length).toBe(before)
  })

  it('follows a policy changed while the desktop is open', async () => {
    await mount()
    expect(fs().writable('/shared/Plans/q1.txt')).toBe(true)
    srv.allow(false)
    await poll()
    expect(fs().writable('/shared/Plans/q1.txt')).toBe(false)
    srv.allow(true)
    await poll()
    expect(fs().writable('/shared/Plans/q1.txt')).toBe(true)
  })
})

describe('Tracker and the rest', () => {
  const row = (name: string) => $$('.tracker-table tbody tr').find((r) => r.textContent?.includes(name))!

  it('has a desktop icon only while mounted', async () => {
    render(<Desktop />)
    const labels = () => $$('.b-desktop-icon-label').map((n) => n.textContent)
    expect(labels()).not.toContain('shared')
    await mount()
    expect(labels().slice(-2)).toEqual(['shared', 'Trash'])
  })

  it('says who changed each file, and that deleting is for everyone', async () => {
    await mount()
    tracker('/shared/Plans')
    expect(row('q1.txt').textContent).toContain('Bea')
    fireEvent.contextMenu(row('q1.txt'))
    fireEvent.click(menuItem('Move to Trash')!)
    await waitFor(() => expect(alertText()).toContain('for everyone'))
    await press('Delete')
    await waitFor(() => expect(srv.live('/Plans/q1.txt')).toBeUndefined())
  })

  it('renames in place', async () => {
    await mount()
    tracker('/shared/Plans')
    fireEvent.contextMenu(row('q1.txt'))
    fireEvent.click(menuItem('Rename…')!)
    const field = $<HTMLInputElement>('.tracker-rename')!
    fireEvent.change(field, { target: { value: 'spring.txt' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(srv.live('/Plans/spring.txt')?.content).toBe('first'))
    await waitFor(() => expect(row('spring.txt')).toBeTruthy())
  })

  it('offers nothing that would change a read-only drive', async () => {
    await mount({ writable: false })
    tracker('/shared/Plans')
    fireEvent.contextMenu(row('q1.txt'))
    expect(menuItem('Move to Trash')!.disabled).toBe(true)
    expect(menuItem('Rename…')!.disabled).toBe(true)
    expect($$('.tracker-status').some((n) => n.textContent?.includes('read only'))).toBe(true)
    expect(fs().mkdir('/shared/x')).toBe(false)
    expect(fs().remove('/shared/Plans')).toBe(false)
  })

  it('offers to copy a folder whose name merely starts like the drive', async () => {
    fs().mkdir('/share')
    await mount()
    tracker('/')
    fireEvent.contextMenu($$('.tracker-table tbody tr').find((r) => r.querySelector('.tracker-cell-name')?.textContent === 'share')!)
    expect(menuItem('Copy to Shared Drive')).toBeTruthy()
  })

  it('copies a folder across, both ways, and beside one of the same name', async () => {
    await mount()
    expect(await copyNode('/shared/Plans', '/boot/home/documents')).toBe('/boot/home/documents/Plans')
    expect(fs().read('/boot/home/documents/Plans/q1.txt')).toBe('first')
    await act(async () => expect(await copyNode('/boot/home/documents/Plans', '/shared')).toBe('/shared/Plans 2'))
    expect(srv.live('/Plans 2/q1.txt')).toMatchObject({ content: 'first', by: 'Ada' })
  })

  it('imports two files of one name beside each other', async () => {
    await mount()
    const file = (t: string) => Object.assign(new File([t], 'n.txt'), { text: async () => t })
    await act(async () => void (await importFiles([file('a'), file('b')], '/shared')))
    expect([srv.live('/n.txt')?.content, srv.live('/n 2.txt')?.content]).toEqual(['a', 'b'])
  })
})
