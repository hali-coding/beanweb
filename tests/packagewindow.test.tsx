import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps'
import { launchApp, unregisterApp } from '@/apps/registry'
import { registerPackageApp } from '@/apps/packageApp'
import { encodeText } from '@/lib/packages/archive'
import { createSaveRequests, SILENCE_MS } from '@/lib/packages/saveRequest'
import type { InstalledPackage } from '@/lib/packages/types'
import { Desktop } from '@/shell/Desktop'
import { useDesktop } from '@/store/desktop'
import { usePackages, writePayload } from '@/store/packages'

/**
 * The window around a package: what the desktop does with what its frame says.
 * The frame's scripts never run here, so the messages are sent by hand.
 */

const PKG = 'com.example.beanpaint'
const pkg: InstalledPackage = {
  manifest: {
    format: 1, id: PKG, name: 'Bean Paint', version: '1.0.0', kind: 'sandboxed', entry: 'main.js',
    window: { defaultW: 400, defaultH: 300 }, permissions: [],
  },
  installedAt: 0, sourceId: 'upload', sizeBytes: 1,
}

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const frame = () => $<HTMLIFrameElement>('.sandbox-frame')!
const button = (label: string) =>
  $$<HTMLButtonElement>('.b-alert-buttons .b-button').find((b) => b.textContent === label)!
const windowOf = (appId: string) => Object.values(useDesktop.getState().windows).find((w) => w.appId === appId)

let posted: Array<Record<string, any>> = []
let id = 0
const say = async (verb: string, args: object = {}) => {
  const message = { id: ++id, verb, ...args }
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data: message, source: frame().contentWindow }))
  })
  return message.id
}
const reply = (n: number) => posted.find((m) => m.id === n)

beforeEach(async () => {
  posted = []
  await writePayload(PKG, { 'main.js': encodeText('1') })
  usePackages.setState({ installed: [pkg] })
  registerPackageApp(pkg)
  render(<Desktop />)
  act(() => void launchApp(PKG))
  await waitFor(() => expect(frame()).toBeTruthy())
  frame().contentWindow!.postMessage = ((m: Record<string, any>) => void posted.push(m)) as Window['postMessage']
})
afterEach(() => {
  unregisterApp(PKG)
  usePackages.setState({ installed: [] })
})

describe('being a window', () => {
  it('raises on a press inside the frame, and closes an open menu', async () => {
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    fireEvent.contextMenu($('.b-workspace')!)
    expect($('.b-menu')).toBeTruthy()
    frame().focus()
    await say('window.press')
    await waitFor(() => expect(useDesktop.getState().activeId).toBe(windowOf(PKG)!.id))
    expect($('.b-menu')).toBeNull()
  })

  it('takes a desktop key only from the frame that has the focus', async () => {
    // Held by something of the desktop's, so the window does not claim it back.
    $<HTMLButtonElement>('.b-deskbar-logo')!.focus()
    await say('window.key', { key: 'w' })
    expect(windowOf(PKG)).toBeTruthy()
    // Focused but behind: closing "the active window" would close another's.
    const mine = windowOf(PKG)!.id
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    frame().focus()
    await say('window.key', { key: 'w' })
    expect(windowOf('tracker')).toBeTruthy()
    act(() => useDesktop.getState().focusWindow(mine))
    frame().focus()
    await say('window.key', { key: 'w' })
    expect(windowOf(PKG)).toBeUndefined()
  })

  it('has the keyboard while it is in front, and gives it up when it is not', async () => {
    await waitFor(() => expect(document.activeElement).toBe(frame()))
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    expect(document.activeElement).not.toBe(frame())
    act(() => useDesktop.getState().focusWindow(windowOf(PKG)!.id))
    await waitFor(() => expect(document.activeElement).toBe(frame()))
  })
})

describe('the keyboard', () => {
  it('is taken from a field left behind in another window', async () => {
    act(() => void launchApp('terminal'))
    await waitFor(() => expect($('.b-window--active input')).toBeTruthy())
    $<HTMLInputElement>('.b-window--active input')!.focus()
    act(() => useDesktop.getState().focusWindow(windowOf(PKG)!.id))
    await waitFor(() => expect(document.activeElement).toBe(frame()))
  })
})

describe('menus', () => {
  const items = [{ id: 'open', label: 'Open…', shortcut: 'Alt+O' }]

  it('are the desktop\'s own, and report the pick by id', async () => {
    await say('menu.set', { menus: [{ title: 'File', items }] })
    const bar = $('.sandbox .b-menubar-item')!
    expect(bar.textContent).toBe('File')
    fireEvent.pointerDown(bar)
    expect($('.b-menu-item-shortcut')!.textContent).toBe('Alt+O')
    fireEvent.click($('.b-menu-item')!)
    expect(posted).toContainEqual({ event: 'menu', item: 'open' })
    await waitFor(() => expect(document.activeElement).toBe(frame()))
  })

  it('close when their own title is pressed again', async () => {
    await say('menu.set', { menus: [{ title: 'File', items }] })
    fireEvent.pointerDown($('.sandbox .b-menubar-item')!)
    expect($('.b-menu')).toBeTruthy()
    fireEvent.pointerDown($('.sandbox .b-menubar-item')!)
    expect($('.b-menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(frame()))
  })

  it('go with the window they belong to', async () => {
    await say('menu.set', { menus: [{ title: 'File', items }] })
    fireEvent.pointerDown($('.sandbox .b-menubar-item')!)
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    expect($('.b-menu')).toBeNull()
    await act(async () => void (await new Promise((r) => setTimeout(r, 5))))
    expect(document.activeElement).not.toBe(frame())
  })

  it('survive being replaced by fewer while one is open', async () => {
    await say('menu.set', { menus: [{ title: 'File', items }, { title: 'Edit', items }] })
    fireEvent.pointerDown($$('.sandbox .b-menubar-item')[1])
    await say('menu.set', { menus: [{ title: 'File', items }] })
    expect($$('.sandbox .b-menubar-item')).toHaveLength(1)
    expect($('.b-menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(frame()))
    // Closed, not hidden: the next set does not bring it back.
    await say('menu.set', { menus: [{ title: 'File', items }, { title: 'Edit', items }] })
    expect($('.b-menu')).toBeNull()

    fireEvent.pointerDown($$('.sandbox .b-menubar-item')[0])
    await say('menu.set', { menus: [] })
    await waitFor(() => expect(document.activeElement).toBe(frame()))
  })

  it('open where the package was right-clicked, and only while it has the focus', async () => {
    // Held by something of the desktop's, so the window does not claim it back.
    $<HTMLButtonElement>('.b-deskbar-logo')!.focus()
    const refused = await say('menu.popup', { items, x: 1, y: 1 })
    await waitFor(() => expect(reply(refused)).toMatchObject({ ok: true, value: null }))
    expect($('.b-menu')).toBeNull()

    frame().focus()
    const n = await say('menu.popup', { items, x: 1, y: 1 })
    fireEvent.click($('.b-menu-item')!)
    await waitFor(() => expect(reply(n)).toMatchObject({ value: 'open' }))

    const m = await say('menu.popup', { items, x: 1, y: 1 })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(reply(m)).toMatchObject({ value: null }))
  })
})

describe('the theme and the file panel', () => {
  const v2 = { ...pkg, manifest: { ...pkg.manifest, format: 2, permissions: ['documents' as const], documents: ['.svg'] } }
  beforeEach(async () => {
    act(() => usePackages.setState({ installed: [v2] }))
    await waitFor(() => expect(frame().srcdoc).toContain('data-theme'))
    frame().focus()
  })

  it('reach the frame when the desktop repaints', async () => {
    const before = frame().srcdoc
    document.documentElement.setAttribute('data-theme', 'dark')
    await waitFor(() => expect(posted).toContainEqual({ event: 'theme', theme: 'dark' }))
    // Rebuilding the page would take the work in it along.
    expect(frame().srcdoc).toBe(before)
    document.documentElement.setAttribute('data-theme', 'light')
  })

  it('opens the panel for the window in front, and for nobody else', async () => {
    const mine = windowOf(PKG)!.id
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    const n = await say('documents.open')
    await waitFor(() => expect(reply(n)).toMatchObject({ ok: false }))
    expect($('.savepanel')).toBeNull()

    act(() => useDesktop.getState().focusWindow(mine))
    frame().focus()
    const m = await say('documents.open')
    const [panel] = useDesktop.getState().savePanels
    expect(panel.title).toBe('Bean Paint: open a file')
    act(() => useDesktop.getState().dismissSavePanel(panel.id, '/boot/home/documents/x.svg'))
    await waitFor(() => expect(reply(m)).toMatchObject({ value: { name: 'x.svg' } }))
  })

  it('forgets what was picked when the window closes', async () => {
    const m = await say('documents.save', { name: 'x.svg' })
    act(() => useDesktop.getState().dismissSavePanel(useDesktop.getState().savePanels[0].id, '/boot/home/documents/x.svg'))
    await waitFor(() => expect(reply(m)).toMatchObject({ ok: true }))
    const w = await say('fs.write', { path: '/boot/home/documents/x.svg', content: 'hi' })
    await waitFor(() => expect(reply(w)).toMatchObject({ ok: true }))

    act(() => useDesktop.getState().closeWindow(windowOf(PKG)!.id))
    act(() => void launchApp(PKG))
    await waitFor(() => expect(frame()).toBeTruthy())
    frame().contentWindow!.postMessage = ((d: Record<string, any>) => void posted.push(d)) as Window['postMessage']
    const r = await say('fs.read', { path: '/boot/home/documents/x.svg' })
    await waitFor(() => expect(reply(r)).toMatchObject({ ok: false }))
  })
})

describe('unsaved work', () => {
  const close = () => act(() => void useDesktop.getState().requestClose(windowOf(PKG)!.id))

  it('closes without a word when there is none', async () => {
    close()
    await waitFor(() => expect(windowOf(PKG)).toBeUndefined())
  })

  it('marks the title, and asks before closing', async () => {
    await say('setTitle', { title: '*notes.txt' })
    await say('window.dirty', { dirty: true, canSave: true })
    expect(windowOf(PKG)!.title).toBe('notes.txt *')
    close()
    await waitFor(() => expect($('.b-alert-text')!.textContent).toContain('"notes.txt"'))
    fireEvent.click(button('Cancel'))
    await act(async () => {})
    expect(windowOf(PKG)).toBeTruthy()

    close()
    await waitFor(() => expect(button("Don't save")).toBeTruthy())
    fireEvent.click(button("Don't save"))
    // The package drops its draft first, while its window can still reach it.
    await waitFor(() => expect(posted.some((m) => m.event === 'discard')).toBe(true))
    expect(windowOf(PKG)).toBeTruthy()
    await say('window.discarded')
    await waitFor(() => expect(windowOf(PKG)).toBeUndefined(), { timeout: 200 })
  })

  it('goes without its draft being dropped, if the package has hung', async () => {
    await say('window.dirty', { dirty: true, canSave: true })
    close()
    await waitFor(() => expect(button("Don't save")).toBeTruthy())
    fireEvent.click(button("Don't save"))
    await waitFor(() => expect(windowOf(PKG)).toBeUndefined(), { timeout: 900 })
  })

  it.each([[true, false], [false, true]])('saves through the package: ok %s', async (ok, stays) => {
    await say('window.dirty', { dirty: true, canSave: true })
    close()
    await waitFor(() => expect(button('Save')).toBeTruthy())
    fireEvent.click(button('Save'))
    await waitFor(() => expect(posted.some((m) => m.event === 'save')).toBe(true))
    await say('window.saved', { token: posted.find((m) => m.event === 'save')!.token, ok })
    await act(async () => {})
    expect(Boolean(windowOf(PKG))).toBe(stays)
  })

  it('comes to the front to save, when closed from behind', async () => {
    await say('window.dirty', { dirty: true, canSave: true })
    act(() => useDesktop.getState().focusWindow(windowOf('tracker')!.id))
    close()
    await waitFor(() => expect(button('Save')).toBeTruthy())
    fireEvent.click(button('Save'))
    await waitFor(() => expect(posted.some((m) => m.event === 'save')).toBe(true))
    expect(useDesktop.getState().activeId).toBe(windowOf(PKG)!.id)
    expect(document.activeElement).toBe(frame())
  })

  it('keeps the version it is in, and what that was allowed, through an update', async () => {
    const update = (permissions: InstalledPackage['manifest']['permissions'], version: string) =>
      act(async () => {
        usePackages.setState({ installed: [{ ...pkg, manifest: { ...pkg.manifest, version, permissions } }] })
        await new Promise((r) => setTimeout(r, 20))
      })
    await say('window.dirty', { dirty: true, canSave: true })
    await update(['fs'], '2.0.0')
    const old = await say('fs.list', { path: '.' })
    await waitFor(() => expect(reply(old)).toMatchObject({ ok: false }))

    // With nothing to lose the window starts again as the new one.
    await say('window.dirty', { dirty: false, canSave: true })
    await update(['fs'], '2.0.1')
    const now = await say('fs.list', { path: '.' })
    await waitFor(() => expect(reply(now)).toMatchObject({ ok: true }))
  })

  it('offers no Save to a package that cannot', async () => {
    await say('window.dirty', { dirty: true, canSave: false })
    close()
    await waitFor(() => expect(button("Don't save")).toBeTruthy())
    expect(button('Save')).toBeUndefined()
  })
})

describe('a package that never answers', () => {
  afterEach(() => vi.useRealTimers())

  it('is given up on, but not while the user is being asked something', async () => {
    vi.useFakeTimers()
    let busy = true
    const saves = createSaveRequests(() => undefined, () => busy)
    const done = vi.fn()
    void saves.request().then(done)
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 10)
    expect(done).not.toHaveBeenCalled()
    busy = false
    // Saying it heard buys one more wait, not one for every time it says so.
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 500)
    saves.heard(1)
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 500)
    saves.heard(1)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(done).toHaveBeenCalledWith('silent')
  })
})
