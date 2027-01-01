import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Desktop } from '@/shell/Desktop'
import { getApp, launchApp, unregisterApp } from '@/apps/registry'
import { factoryReset } from '@/lib/disk'
import { getContainer } from '@/lib/container'
import { OPEN_POLICY, setPolicy } from '@/lib/policy'
import { parseSession } from '@/pro/api'
import { attachUrl, windowId } from '@/pro/container'
import { installBeanContainer } from '@/pro/BeanContainer'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'

/** xterm needs a canvas and a layout, neither of which jsdom has. */
const term = vi.hoisted(() => ({ made: [] as { resize?: (s: { cols: number; rows: number }) => void; resets: number; disposed: boolean; wheel?: (e: WheelEvent) => boolean; keys?: (e: KeyboardEvent) => boolean }[] }))
vi.mock('@/pro/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    resets = 0
    disposed = false
    keys?: (e: KeyboardEvent) => boolean
    resize?: (s: { cols: number; rows: number }) => void
    constructor() { term.made.push(this) }
    loadAddon() {}
    open() {}
    focus() {}
    reset() { this.resets++ }
    dispose() { this.disposed = true }
    attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) { this.keys = fn }
    attachCustomWheelEventHandler(fn: (e: WheelEvent) => boolean) { this.wheel = fn }
    wheel?: (e: WheelEvent) => boolean
    onResize(fn: (s: { cols: number; rows: number }) => void) { this.resize = fn }
  },
  FitAddon: class { fit() {} },
  AttachAddon: class {},
}))

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = []
  static OPEN = 1
  readyState = 0
  url: string
  constructor(url: string) {
    super()
    this.url = url
    FakeSocket.all.push(this)
  }
  sent: string[] = []
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  shell() {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
    this.dispatchEvent(new MessageEvent('message', { data: '$ ' }))
  }
  end(code: number, reason = '') {
    this.readyState = 3
    this.dispatchEvent(new CloseEvent('close', { code, reason }))
  }
}

let answer: (path: string) => Response
let kept: number | null | undefined
const asked: [string, unknown][] = []
const latest = () => FakeSocket.all.at(-1)!

beforeEach(() => {
  term.made.length = 0
  FakeSocket.all = []
  asked.length = 0
  kept = 120
  answer = () => Response.json({ ok: true })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (!init?.method) return Response.json({ state: 'running', keep: kept })
    asked.push([path, JSON.parse((init.body as string) ?? 'null')])
    return answer(path)
  })
})
afterEach(() => {
  unregisterApp('beancontainer')
  unregisterApp('beancontainer-preferences')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function openWindow() {
  installBeanContainer(true)
  render(<Desktop />)
  act(() => void launchApp('beancontainer'))
  await waitFor(() => expect(FakeSocket.all).toHaveLength(1))
}
const menu = (title: string, item: string) => {
  const bar = screen.getByText('Container', { selector: '.b-menubar *' }).closest('.b-menubar')!
  fireEvent.pointerDown([...bar.querySelectorAll('*')].find((e) => e.textContent === title && !e.children.length)!)
  fireEvent.click(screen.getByText(item))
}

describe('who has it', () => {
  it('is read from the session as no unless it says yes', () => {
    const allowed = (policy: object) => parseSession({ user: { name: 'ada' }, policy })!.policy.allowContainer
    expect(allowed({ allowContainer: true })).toBe(true)
    expect(allowed({})).toBe(false)
    expect(allowed({ allowContainer: 'yes' })).toBe(false)
  })

  it('exists only when allowed, and is taken back when it no longer is', () => {
    installBeanContainer(true)
    expect(getApp('beancontainer')).toBeDefined()
    expect(getContainer()).not.toBeNull()
    expect(useFs.getState().nodes['/boot/apps/BeanContainer']?.appId).toBe('beancontainer')
    unregisterApp('beancontainer')
    installBeanContainer(false)
    expect(getApp('beancontainer')).toBeUndefined()
    expect(useFs.getState().nodes['/boot/apps/BeanContainer']).toBeUndefined()
  })
})

describe('the window', () => {
  it('names itself to the server and clears the notice at the first byte', async () => {
    await openWindow()
    expect(latest().url).toMatch(/^ws:.*\/api\/pro\/container\/attach\?id=[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}&cols=80&rows=24$/)
    expect(screen.getByRole('status').textContent).toContain('Starting your container…')
    act(() => latest().shell())
    expect(screen.queryByRole('status')).toBeNull()
    act(() => term.made.at(-1)!.resize!({ cols: 100, rows: 40 }))
    await waitFor(() => expect(asked.at(-1)).toEqual(['/api/pro/container/resize', { id: new URL(latest().url).searchParams.get('id'), cols: 100, rows: 40 }]))
  })

  it('offers a new shell after exit, and none once access is gone', async () => {
    await openWindow()
    act(() => latest().shell())
    act(() => latest().end(4000))
    expect(screen.getByRole('status').textContent).toContain('The shell has ended.')
    fireEvent.click(screen.getByText('New Shell'))
    expect(FakeSocket.all).toHaveLength(2)
    act(() => latest().end(4001, 'You have been logged out.'))
    expect(screen.getByRole('status').textContent).toContain('You have been logged out.')
    expect(screen.queryByText('Try Again')).toBeNull()
  })

  it('reconnects by itself when the connection drops', async () => {
    await openWindow()
    act(() => latest().shell())
    vi.useFakeTimers()
    act(() => latest().end(1006))
    expect(FakeSocket.all).toHaveLength(1)
    act(() => void vi.advanceTimersByTime(500))
    expect(FakeSocket.all).toHaveLength(2)
    act(() => latest().shell())
    expect(term.made.at(-1)!.resets).toBe(2)
  })

  it('resets only when told to twice, and ignores the old shell ending', async () => {
    await openWindow()
    act(() => latest().shell())
    const old = latest()
    menu('Container', 'Reset…')
    fireEvent.click(await screen.findByText('Cancel'))
    expect(asked).toEqual([])
    menu('Container', 'Reset…')
    fireEvent.click(await screen.findByText('Reset', { selector: 'button, button *' }))
    await waitFor(() => expect(FakeSocket.all).toHaveLength(2))
    expect(asked.map((a) => a[0])).toEqual(['/api/pro/container/reset'])
    act(() => latest().shell())
    act(() => old.end(4000)) // late, and no longer ours
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('stops when told to twice, and starts again only when asked', async () => {
    await openWindow()
    act(() => latest().shell())
    menu('Container', 'Stop…')
    await screen.findByText(/Your files and what you installed are kept/)
    fireEvent.click(screen.getByText('Stop', { selector: 'button, button *' }))
    await screen.findByText('Your container is stopped.')
    expect(asked.map((a) => a[0])).toEqual(['/api/pro/container/stop'])
    expect(FakeSocket.all).toHaveLength(1)
    fireEvent.click(screen.getByText('Start'))
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('has its settings in a window of their own, which Confirm saves and closes', async () => {
    kept = 90
    await openWindow()
    menu('Container', 'Preferences…')
    const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name })
    const confirm = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm' })
    await waitFor(() => expect(radio('90 minutes').checked).toBe(true))
    expect(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['30', '90', '120', '480', '1440', 'null'])
    fireEvent.click(radio('Until I stop it'))
    expect(asked).toEqual([])
    answer = () => Response.json({ error: 'No.' }, { status: 502 })
    fireEvent.click(confirm())
    expect((await screen.findByRole('alert')).textContent).toBe('No.')
    await waitFor(() => expect(confirm().disabled).toBe(false))
    answer = () => Response.json({ ok: true })
    fireEvent.click(confirm())
    await waitFor(() => expect(screen.queryByRole('radio')).toBeNull())
    expect(asked).toEqual(Array(2).fill(['/api/pro/container/keep', { minutes: null }]))
    expect(useDesktop.getState().alerts).toEqual([])
    // With nothing changed it only closes.
    menu('Container', 'Preferences…')
    await waitFor(() => expect(confirm().disabled).toBe(false))
    fireEvent.click(confirm())
    await waitFor(() => expect(screen.queryByRole('radio')).toBeNull())
    expect(asked).toHaveLength(2)
  })

  it('asks before closing its settings over an unsaved choice', async () => {
    await openWindow()
    menu('Container', 'Preferences…')
    fireEvent.click(await screen.findByRole('radio', { name: '8 hours' }))
    const close = () => act(async () => void useDesktop.getState().requestClose(useDesktop.getState().activeId!))
    await close()
    const cancel = await screen.findByText('Cancel')
    await act(async () => void fireEvent.click(cancel))
    expect(screen.getByRole<HTMLInputElement>('radio', { name: '8 hours' }).checked).toBe(true)
    await close()
    await screen.findByText('Save your changes before closing?')
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!)
    await waitFor(() => expect(screen.queryByRole('radio')).toBeNull())
    expect(asked).toEqual([['/api/pro/container/keep', { minutes: 480 }]])
  })

  it('offers to try again when the settings cannot be read', async () => {
    kept = undefined
    await openWindow()
    menu('Container', 'Preferences…')
    await screen.findByText(/could not be read/)
    expect(screen.queryByRole('radio')).toBeNull()
    kept = null
    fireEvent.click(screen.getByText('Try Again'))
    expect((await screen.findByRole<HTMLInputElement>('radio', { name: 'Until I stop it' })).checked).toBe(true)
  })

  it('leaves Alt+W to the desktop and the rest of Alt to the shell', async () => {
    await openWindow()
    const keys = term.made.at(-1)!.keys!
    expect(keys(new KeyboardEvent('keydown', { key: 'w', altKey: true }))).toBe(false)
    expect(keys(new KeyboardEvent('keydown', { key: 'b', altKey: true }))).toBe(true)
    expect(keys(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', ctrlKey: true }))).toBe(true)
  })

  it('scrolls the history on the server, and typing returns to the prompt', async () => {
    await openWindow()
    act(() => latest().shell())
    const { wheel, keys } = term.made.at(-1)!
    wheel!(new WheelEvent('wheel', { deltaY: -20 }))
    expect(latest().sent).toEqual([]) // not three lines yet
    wheel!(new WheelEvent('wheel', { deltaY: -80 }))
    expect(latest().sent).toEqual(['\x1b[9001~\x1b[9001~'])
    keys!(new KeyboardEvent('keydown', { key: 'Shift' }))
    keys!(new KeyboardEvent('keydown', { key: 'l' }))
    keys!(new KeyboardEvent('keydown', { key: 's' }))
    expect(latest().sent.slice(1)).toEqual(['\x1b[9003~'])
  })

  it('lets go of everything when it closes', async () => {
    await openWindow()
    act(() => latest().shell())
    await act(async () => void (await useDesktop.getState().requestClose(useDesktop.getState().activeId!)))
    expect(latest().readyState).toBe(3)
    expect(term.made.every((t) => t.disposed)).toBe(true)
  })
})

describe('factory reset', () => {
  it('takes the container along, and says so when it could not', async () => {
    installBeanContainer(true)
    expect(await factoryReset()).toBeNull()
    expect(asked.map((a) => a[0])).toEqual(['/api/pro/container/erase'])
    expect(useFs.getState().nodes['/boot/apps/BeanContainer']).toBeDefined()
    answer = () => Response.json({ error: 'BeanContainer is not running.' }, { status: 503 })
    expect(await factoryReset()).toMatch(/still has everything.*\n\nBeanContainer is not running\./s)
  })

  it('names the container in its warning only when there is one', async () => {
    void useDesktop.getState().beginShutdown('reset')
    expect(useDesktop.getState().alerts.at(-1)!.text).not.toMatch(/BeanContainer/)
    useDesktop.setState({ alerts: [] })
    installBeanContainer(true)
    void useDesktop.getState().beginShutdown('reset')
    expect(useDesktop.getState().alerts.at(-1)!.text).toMatch(/BeanContainer/)
  })
})

it('uses wss behind https', () => {
  expect(attachUrl('x', 1, 2, { href: 'https://pro.example/', protocol: 'https:' } as Location)).toBe('wss://pro.example/api/pro/container/attach?id=x&cols=1&rows=2')
  expect(windowId()).not.toBe(windowId())
})

it('is never part of the open policy', () => {
  setPolicy(OPEN_POLICY)
  expect(OPEN_POLICY.allowContainer).toBe(false)
})
