import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SHIM from '@/lib/packages/guest/shim.js?raw'

/**
 * The guest's half of the protocol, run here rather than in a frame.
 *
 * jsdom never executes an iframe's scripts, so the shim is evaluated with a
 * stand-in for `parent`. What that cannot show is the browser's own part --
 * focus crossing into a frame, the sandbox, the CSP. Drive the browser.
 */

interface Item { label?: string; shortcut?: string; disabled?: boolean; separator?: boolean; onSelect?: () => void }
interface Bw {
  setMenus(menus: Array<{ title: string; items: Item[] }>): Promise<void>
  popupMenu(items: Item[], at?: object): Promise<Item | null>
  setDirty(dirty: boolean): Promise<void>
  onSave(fn: () => unknown): void
  onDiscard(fn: () => unknown): void
  ready(): Promise<unknown>
}

const sent: Array<Record<string, any>> = []
const host = { postMessage: (m: Record<string, any>) => void sent.push(m) }
let listeners: Array<[string, any, any]> = []

const deliver = (data: object, source: unknown = host) => {
  const e = new Event('message')
  Object.assign(e, { data })
  Object.defineProperty(e, 'source', { value: source })
  window.dispatchEvent(e)
}
const last = (verb: string) => sent.filter((m) => m.verb === verb).at(-1)!
const press = (init: KeyboardEventInit, target: EventTarget = document.body) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(e)
  return e
}

const nativeFocus = HTMLElement.prototype.focus

function boot(): Bw {
  HTMLElement.prototype.focus = nativeFocus
  // Each boot is a page of its own; the last one's listeners go with it.
  for (const [type, fn, opts] of listeners) window.removeEventListener(type, fn, opts)
  listeners = []
  const real = window.addEventListener
  window.addEventListener = ((type: string, fn: any, opts: any) => {
    listeners.push([type, fn, opts])
    real.call(window, type, fn, opts)
  }) as typeof window.addEventListener
  new Function('parent', SHIM)(host)
  window.addEventListener = real
  return (window as unknown as { bw: Bw }).bw
}

let bw: Bw
beforeEach(() => {
  sent.length = 0
  document.body.innerHTML = ''
  bw = boot()
})

describe('what it listens to', () => {
  it('ignores a message that is not from the page around it', async () => {
    const seen = vi.fn()
    void bw.ready().then(seen)
    deliver({ id: last('ready').id, ok: true, value: 'forged' }, window)
    await Promise.resolve()
    expect(seen).not.toHaveBeenCalled()
    deliver({ id: last('ready').id, ok: true, value: 'real' })
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith('real'))
  })

  it('tells the desktop about a press, and about its keys, which the package never sees', () => {
    const own = vi.fn()
    document.body.addEventListener('keydown', own)
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(last('window.press')).toBeTruthy()
    expect(press({ key: 'w', altKey: true }).defaultPrevented).toBe(true)
    expect(last('window.key')).toMatchObject({ key: 'w', shift: false })
    press({ key: 'Tab', altKey: true, shiftKey: true })
    expect(last('window.key')).toMatchObject({ key: 'tab', shift: true })
    expect(own).not.toHaveBeenCalled()
    press({ key: 'Tab' })
    expect(own).toHaveBeenCalledTimes(1)
  })
})

describe('the keyboard', () => {
  afterEach(() => void vi.restoreAllMocks())

  it('keeps the field a starting package asked for until it is given the keyboard', () => {
    document.body.innerHTML = '<input id="a"><input id="b">'
    const has = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    document.getElementById('a')!.focus()
    document.getElementById('b')!.focus()
    expect(document.activeElement).toBe(document.body)
    has.mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    expect(document.activeElement!.id).toBe('b')
    // Once: coming back to the window later leaves the caret where it was.
    document.getElementById('a')!.focus()
    window.dispatchEvent(new Event('focus'))
    expect(document.activeElement!.id).toBe('a')
  })
})

describe('menus', () => {
  it('sends text and ids, and runs the item that was picked', () => {
    const open = vi.fn()
    void bw.setMenus([{ title: 'File', items: [{ label: 'Open…', onSelect: open }, { separator: true }] }])
    const { menus } = last('menu.set')
    expect(menus[0].items[0]).toMatchObject({ label: 'Open…' })
    expect(menus[0].items[0].onSelect).toBeUndefined()
    // Redrawn while the menu was open: the pick is from the older set.
    void bw.setMenus([{ title: 'File', items: [{ label: 'Open…' }] }])
    deliver({ event: 'menu', item: menus[0].items[0].id })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('binds every shortcut it shows', () => {
    const save = vi.fn()
    const redo = vi.fn()
    const off = vi.fn()
    void bw.setMenus([
      {
        title: 'File',
        items: [
          { label: 'Save', shortcut: 'Alt+S', onSelect: save },
          { label: 'Redo', shortcut: 'Alt+Shift+Z', onSelect: redo },
          { label: 'Revert', shortcut: 'Alt+R', disabled: true, onSelect: off },
        ],
      },
    ])
    expect(press({ key: 's', altKey: true }).defaultPrevented).toBe(true)
    press({ key: 'z', altKey: true })
    press({ key: 'Z', altKey: true, shiftKey: true })
    press({ key: 'r', altKey: true })
    // Alt on a Mac types another letter; the key is still S.
    press({ key: 'ß', code: 'KeyS', altKey: true })
    press({ key: 's' })
    expect([save, redo, off].map((f) => f.mock.calls.length)).toEqual([2, 1, 0])
  })

  it('runs the enabled one of two that share a key, and keeps a disabled one from the browser', () => {
    const on = vi.fn()
    const off = vi.fn()
    void bw.setMenus([{ title: 'Edit', items: [
      { label: 'Cut row', shortcut: 'Alt+K', disabled: true, onSelect: off },
      { label: 'Cut cell', shortcut: 'Alt+K', onSelect: on },
      { label: 'Save', shortcut: 'Alt+S', disabled: true, onSelect: off },
    ] }])
    press({ key: 'k', altKey: true })
    expect(press({ key: 's', altKey: true }).defaultPrevented).toBe(true)
    expect([on, off].map((f) => f.mock.calls.length)).toEqual([1, 0])
  })

  it('neither shows nor binds a shortcut with Ctrl, which is the browser\'s', () => {
    const save = vi.fn()
    void bw.setMenus([{ title: 'File', items: [{ label: 'Save', shortcut: 'Ctrl+S', onSelect: save }] }])
    expect(last('menu.set').menus[0].items[0].shortcut).toBeUndefined()
    press({ key: 's' })
    press({ key: 's', ctrlKey: true })
    expect(save).not.toHaveBeenCalled()
  })

  it('leaves Delete to a field being typed in', () => {
    const remove = vi.fn()
    void bw.setMenus([{ title: 'Edit', items: [{ label: 'Delete', shortcut: 'Del', onSelect: remove }] }])
    const input = document.body.appendChild(document.createElement('input'))
    expect(press({ key: 'Delete' }, input).defaultPrevented).toBe(false)
    press({ key: 'Delete' })
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('resolves a right-click menu to the item, and runs it', async () => {
    const cut = vi.fn()
    const item = { label: 'Cut', onSelect: cut }
    const pick = bw.popupMenu([item], { clientX: 5, clientY: 6 })
    const call = last('menu.popup')
    expect(call).toMatchObject({ x: 5, y: 6 })
    deliver({ id: call.id, ok: true, value: call.items[0].id })
    expect(await pick).toBe(item)
    expect(cut).toHaveBeenCalledTimes(1)
  })
})

describe('not saving on the way out', () => {
  it.each([
    ['nothing to drop', null],
    ['a draft', async () => undefined],
    ['a draft it cannot drop', () => { throw new Error('no') }],
  ])('answers with %s', async (_, fn) => {
    if (fn) bw.onDiscard(fn)
    deliver({ event: 'discard' })
    await vi.waitFor(() => expect(last('window.discarded')).toBeTruthy())
  })
})

describe('saving on the way out', () => {
  const answer = async (fn: () => unknown) => {
    bw.onSave(fn)
    deliver({ event: 'save', token: 3 })
    expect(last('window.saving')).toMatchObject({ token: 3 })
    await vi.waitFor(() => expect(last('window.saved')).toBeTruthy())
    return last('window.saved').ok
  }

  it('says whether it can', () => {
    void bw.setDirty(true)
    expect(last('window.dirty')).toMatchObject({ dirty: true, canSave: false })
    bw.onSave(() => true)
    expect(last('window.dirty')).toMatchObject({ dirty: true, canSave: true })
  })
  it('reads nothing at all as saved', async () => expect(await answer(() => undefined)).toBe(true))
  it('reads false as not saved', async () => expect(await answer(async () => false)).toBe(false))
  it('reads an error as not saved', async () =>
    expect(await answer(() => { throw new Error('disk') })).toBe(false))
})
