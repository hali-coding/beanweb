import { beforeEach, describe, expect, it, vi } from 'vitest'
import KIT from '@/lib/packages/guest/kit.js?raw'
import TOKENS from '@/styles/tokens.css?raw'

/** `bw.ui`, run here with a stand-in for the page around the frame. */

type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any
const host = {}
const bw: Any = {}
;(window as Any).bw = bw
const style = document.createElement('style')
style.textContent = TOKENS
document.head.append(style)
document.documentElement.setAttribute('data-theme', 'light')
new Function('parent', KIT)(host)
const { ui } = bw

const theme = (name: string, source: unknown = host) => {
  const e = new Event('message')
  Object.assign(e, { data: { event: 'theme', theme: name } })
  Object.defineProperty(e, 'source', { value: source })
  window.dispatchEvent(e)
}
const key = (el: Element, k: string) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
  el.dispatchEvent(e)
  return e
}
const mount = <T extends Element>(el: T): T => document.body.appendChild(el)
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)

beforeEach(() => {
  document.body.innerHTML = ''
  document.documentElement.setAttribute('data-theme', 'light')
})

describe('the theme', () => {
  it('follows the desktop, and only the desktop', () => {
    const seen = vi.fn()
    const off = bw.onTheme(seen)
    theme('dark', window)
    expect(bw.theme().name).toBe('light')
    theme('dark')
    theme('dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(seen).toHaveBeenCalledTimes(1)
    expect(seen.mock.calls[0][0]).toMatchObject({ name: 'dark', colors: { panel: '#6e6e6e' } })
    off()
    theme('light')
    expect(seen).toHaveBeenCalledTimes(1)
    expect(bw.theme().colors.panel).toBe('#d8d8d8')
  })
})

describe('building elements', () => {
  it('takes text as text', () => {
    const el = ui.el('p', { class: 'a b', data: { id: 7 }, hidden: true, 'aria-label': 'x' }, '<b>hi</b>', null, ['!', ui.el('i')])
    expect(el.outerHTML).toBe('<p class="a b" data-id="7" hidden="" aria-label="x">&lt;b&gt;hi&lt;/b&gt;!<i></i></p>')
    expect(ui.button('<img src=x>', null).querySelector('img')).toBeNull()
    expect(ui.list([{ id: 1, label: '<img src=x>' }]).querySelector('img')).toBeNull()
  })

  it('makes the desktop\'s own controls', () => {
    const go = vi.fn()
    const b = ui.button('Go', go, { isDefault: true, disabled: false, pressed: false })
    expect(b.className).toBe('b-button b-button--default')
    expect(b.getAttribute('aria-pressed')).toBe('false')
    b.click()
    expect(go).toHaveBeenCalledTimes(1)

    const on = vi.fn()
    const c = mount(ui.checkbox('Grid', { checked: true, onChange: on }))
    expect((c as Any).input.checked).toBe(true)
    ;(c as Any).input.click()
    expect(on.mock.calls[0][0]).toBe(false)

    const r = mount(ui.radios('Size', ['16', { value: 32, label: 'Big' }], { value: 32, onChange: on }))
    expect((r as Any).value).toBe('32')
    r.querySelector('input')!.click()
    expect(on).toHaveBeenLastCalledWith('16')

    const s = ui.select([{ value: 'a', label: 'A' }, 'b'], { value: 'b' })
    expect(s.value).toBe('b')
    s.setOptions(['b', 'c'])
    expect(s.value).toBe('b')

    const p = ui.progress(5, 10)
    expect(p.firstChild.style.width).toBe('50%')
  })
})

describe('a list', () => {
  it('is chosen from by pointer and by key', () => {
    const chosen = vi.fn()
    const opened = vi.fn()
    const el = mount(ui.list(['a', { id: 'b', label: 'Bee' }, 'c'], { onSelect: chosen, onOpen: opened }))
    ;(el.children[0] as HTMLElement).click()
    key(el, 'ArrowDown')
    expect(chosen.mock.calls.map((c) => c[0])).toEqual(['a', 'b'])
    expect((el.children[1] as HTMLElement).dataset.selected).toBe('true')
    key(el, 'Enter')
    expect(opened.mock.calls[0][0]).toBe('b')
    ;(el as Any).setItems(['c'])
    expect((el as Any).selected).toBeNull()
  })
})

describe('tabs', () => {
  it('move with the arrows and tell only of a change', () => {
    const chosen = vi.fn()
    const el = mount(ui.tabs([{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], { onSelect: chosen }))
    ;(el.children[0] as HTMLElement).click()
    expect(chosen).not.toHaveBeenCalled()
    key(el.children[0], 'ArrowRight')
    expect(chosen).toHaveBeenCalledWith('y')
    expect(document.activeElement).toBe(el.children[1])
    expect(el.children[1].getAttribute('aria-selected')).toBe('true')
  })
})

describe('a sheet', () => {
  it('asks for a line of text, and gives the page back as it was', async () => {
    const page = mount(document.createElement('div'))
    const answer = ui.prompt('Name', 'old')
    expect(page.inert).toBe(true)
    const input = $<HTMLInputElement>('.b-sheet input')!
    expect(document.activeElement).toBe(input)
    input.value = ' new '
    key(input, 'Enter')
    expect(await answer).toBe('new')
    expect($('.b-sheet')).toBeNull()
    expect(page.inert).toBe(false)
  })

  it('is null when cancelled, by Esc or by button', async () => {
    const a = ui.prompt('Name')
    key($('.b-sheet input')!, 'Escape')
    expect(await a).toBeNull()
    const b = ui.sheet({ title: 'Sure?' })
    $<HTMLButtonElement>('.b-sheet-buttons button')!.click()
    expect(await b).toBeNull()
  })

  it('stays open, and says why, when what it was for fails', async () => {
    const submit = vi.fn().mockRejectedValueOnce(new Error('No such firm')).mockResolvedValueOnce({ id: 4 })
    const answer = ui.sheet({ title: 'New', submit })
    const ok = $<HTMLButtonElement>('.b-sheet .b-button--default')!
    ok.click()
    await vi.waitFor(() => expect($('.b-sheet-error')!.textContent).toBe('No such firm'))
    expect(ok.disabled).toBe(false)
    ok.click()
    expect(await answer).toEqual({ id: 4 })
  })

  it('leaves Enter to a field of several lines', () => {
    void ui.sheet({ title: 'Note', content: ui.textField({ multiline: true }) })
    expect(key($('.b-sheet textarea')!, 'Enter').defaultPrevented).toBe(false)
    expect($('.b-sheet')).toBeTruthy()
  })
})
