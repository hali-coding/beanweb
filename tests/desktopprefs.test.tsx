import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps' // side-effect: registers every app

import { launchApp } from '@/apps/registry'
import { Desktop } from '@/shell/Desktop'
import { useDesktop } from '@/store/desktop'
import { useSettings } from '@/store/settings'

/**
 * Three things the desktop now remembers across a reload, beside the theme and
 * the clock: Tracker's view mode, the applications pinned to the desktop, and
 * the ones it opens when it boots.
 */

const STORAGE_KEY = 'beanweb.settings.v1'

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const labels = () => $$('.b-menu-item').map((n) => n.querySelectorAll('span')[1]?.textContent)
const byText = <T extends Element = HTMLElement>(sel: string, text: string) =>
  $$<T>(sel).find((n) => n.textContent?.includes(text))
const deskLabels = () => $$('.b-desktop-icon-label').map((n) => n.textContent)
const windowCount = () => Object.keys(useDesktop.getState().windows).length

/** A fresh copy of the settings store, so `load()` runs against what is on disk. */
async function reboot() {
  vi.resetModules()
  return (await import('@/store/settings')).useSettings
}

/** Let the 250 ms debounced write land. */
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 300))
  })
}

describe("Tracker's view mode", () => {
  it('is the setting, so it survives the window and a reload', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.tracker-view--icon')).toBeTruthy())

    fireEvent.contextMenu($('.tracker-view')!)
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    fireEvent.click(byText('.b-menu-item', 'List view')!)

    expect($('.tracker-view--list')).toBeTruthy()
    expect(useSettings.getState().trackerView).toBe('list')

    // A Tracker opened afterwards starts in the same view.
    act(() => void launchApp('tracker', { path: '/boot' }))
    await waitFor(() => expect($$('.tracker-view--list')).toHaveLength(2))

    await flush()
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).trackerView).toBe('list')
    expect((await reboot()).getState().trackerView).toBe('list')
  })

  it('reads a missing or unknown value back as icon view', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme: 'light', trackerView: 'tiles' }))
    expect((await reboot()).getState().trackerView).toBe('icon')
  })
})

describe('pinning an application to the desktop', () => {
  it('pins from Tracker, opens from the desktop, and unpins from the icon', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.b-window')).toBeTruthy())
    act(() => void launchApp('tracker', { path: '/boot/apps' }))
    await waitFor(() => expect(byText('.tracker-icon', 'Pulse')).toBeTruthy())

    fireEvent.contextMenu(byText('.tracker-icon', 'Pulse')!)
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    fireEvent.click(byText('.b-menu-item', 'Pin to Desktop')!)

    // Pins sit above Trash, which keeps the foot of the column.
    await waitFor(() => expect(deskLabels()).toContain('Pulse'))
    expect(deskLabels().at(-1)).toBe('Trash')
    expect(useSettings.getState().pinned).toEqual(['pulse'])

    // Wait on the window count, never a title: apps retitle themselves.
    const before = windowCount()
    fireEvent.doubleClick(byText('.b-desktop-icon', 'Pulse')!)
    await waitFor(() => expect(windowCount()).toBe(before + 1))

    // Tracker now offers the way back out.
    fireEvent.contextMenu(byText('.tracker-icon', 'Pulse')!)
    await waitFor(() => expect(labels()).toContain('Remove from Desktop'))
    fireEvent.pointerDown(document.body)

    fireEvent.contextMenu(byText('.b-desktop-icon', 'Pulse')!)
    await waitFor(() => expect(labels()).toEqual(['Open', 'Launch at Startup', 'Remove from Desktop']))
    fireEvent.click(byText('.b-menu-item', 'Remove from Desktop')!)
    await waitFor(() => expect(deskLabels()).not.toContain('Pulse'))
    expect(useSettings.getState().pinned).toEqual([])
  })

  it('pins a running application from its Deskbar entry', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.b-window')).toBeTruthy())
    act(() => void launchApp('tetris'))
    await waitFor(() => expect(byText('.b-deskbar-app', 'Tetris')).toBeTruthy())

    fireEvent.contextMenu(byText('.b-deskbar-app', 'Tetris')!)
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    fireEvent.click(byText('.b-menu-item', 'Pin to Desktop')!)
    await waitFor(() => expect(deskLabels()).toContain('Tetris'))
  })

  it('never offers an app the desktop already carries', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.b-window')).toBeTruthy())
    act(() => void launchApp('tracker', { path: '/boot/apps' }))
    await waitFor(() => expect(byText('.tracker-icon', 'Terminal')).toBeTruthy())

    fireEvent.contextMenu(byText('.tracker-icon', 'Terminal')!)
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    expect(labels()).not.toContain('Pin to Desktop')

    // And a record claiming otherwise draws it once, not twice.
    act(() => useSettings.setState({ pinned: ['terminal', 'nonexistent.app'] }))
    expect(deskLabels().filter((l) => l === 'Terminal')).toHaveLength(1)
    expect(deskLabels()).toHaveLength(5)
  })

  it('wraps a long column and keeps Trash at the foot of the first one', async () => {
    // jsdom's viewport is 1024x768: nine rows of 76px under a 16px margin.
    const pins = ['pulse', 'draw', 'tetris', 'basic', 'claude', 'styledit']
    act(() => useSettings.setState({ pinned: pins }))
    render(<Desktop />)
    await waitFor(() => expect(deskLabels()).toHaveLength(11))

    const where = (label: string) =>
      byText('.b-desktop-icon', label)!.style.transform.match(/(\d+)px, (\d+)px/)!.slice(1).map(Number)
    const rows = Math.floor((window.innerHeight - 16 - 46) / 76)
    expect(where('Trash')).toEqual([16, 16 + (rows - 1) * 76])
    // The fixed icons and the pins fill the rest of the first column, then
    // carry on at the top of the second.
    expect(where('beanweb')).toEqual([16, 16])
    const overflow = pins.length + 4 - (rows - 1)
    expect(overflow).toBeGreaterThan(0)
    expect(where('StyledEdit')).toEqual([96, 16 + (overflow - 1) * 76])
  })

  it('folds the pins that do not fit across a narrow screen into one icon', async () => {
    // 240px holds two columns of five rows: four fixed icons, Trash, and room
    // for four more before the last free slot has to hold the rest.
    const size = { innerWidth: window.innerWidth, innerHeight: window.innerHeight }
    const resize = (w: number, h: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: w })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: h })
      fireEvent(window, new Event('resize'))
    }
    const pins = ['pulse', 'draw', 'tetris', 'basic', 'claude', 'styledit']
    act(() => useSettings.setState({ pinned: pins }))
    render(<Desktop />)
    await waitFor(() => expect(deskLabels()).toHaveLength(11))

    try {
      resize(240, 480)
      await waitFor(() => expect(deskLabels()).toContain('2 more'))
      expect(deskLabels()).not.toContain('Claude')
      expect(deskLabels()).not.toContain('StyledEdit')
      // Every icon, the folded one included, lies wholly on the screen.
      for (const icon of $$('.b-desktop-icon')) {
        const x = Number(icon.style.transform.match(/(\d+)px/)![1])
        expect(x + 72).toBeLessThanOrEqual(240)
      }

      // Opening it lists what it holds, and each entry launches.
      const before = windowCount()
      fireEvent.doubleClick(byText('.b-desktop-icon', '2 more')!)
      await waitFor(() => expect($('.b-menu')).toBeTruthy())
      expect(labels()).toEqual(['Claude', 'StyledEdit'])
      fireEvent.click(byText('.b-menu-item', 'StyledEdit')!)
      await waitFor(() => expect(windowCount()).toBe(before + 1))
    } finally {
      resize(size.innerWidth, size.innerHeight)
    }
    // And with the room back, they unfold.
    await waitFor(() => expect(deskLabels()).toContain('StyledEdit'))
    expect(deskLabels()).not.toContain('2 more')
  })

  it('keeps the pins across a reload, deduped and validated', async () => {
    useSettings.getState().pinApp('draw')
    useSettings.getState().pinApp('draw')
    useSettings.getState().pinApp('basic')
    expect(useSettings.getState().pinned).toEqual(['draw', 'basic'])
    await flush()
    expect((await reboot()).getState().pinned).toEqual(['draw', 'basic'])

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ pinned: ['a', 'a', 3, '', 'b'] }))
    expect((await reboot()).getState().pinned).toEqual(['a', 'b'])

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ pinned: 'draw' }))
    expect((await reboot()).getState().pinned).toEqual([])
  })
})

describe('applications launched at startup', () => {
  const appIds = () => Object.values(useDesktop.getState().windows).map((w) => w.appId)
  /**
   * The front-most window's app: the highest z among live windows, which is
   * what `WindowLayer` draws on top. Not `order.at(-1)` -- that is creation
   * order, and focusing an earlier window raises its z without moving it.
   */
  const frontApp = () => {
    const { windows, activeId } = useDesktop.getState()
    const live = Object.values(windows).filter((w) => !w.minimized)
    const front = live.reduce((a, b) => (b.z > a.z ? b : a))
    expect(front.id).toBe(activeId)
    return front.appId
  }

  it('boots on a home Tracker by default', async () => {
    expect(useSettings.getState().startup).toEqual(['tracker'])
    render(<Desktop />)
    await waitFor(() => expect(windowCount()).toBe(1))
    expect(Object.values(useDesktop.getState().windows)[0]).toMatchObject({
      appId: 'tracker',
      title: 'home',
      args: { path: '/boot/home' },
    })
  })

  it('opens every startup app in order, the last in front, and skips what is gone', async () => {
    act(() =>
      useSettings.setState({ startup: ['terminal', 'nonexistent.app', 'about', 'tracker', 'pulse'] }),
    )
    render(<Desktop />)
    // About is hidden, so it is no more launchable at boot than from the menu.
    await waitFor(() => expect(windowCount()).toBe(3))
    expect(appIds().sort()).toEqual(['pulse', 'terminal', 'tracker'])
    expect(frontApp()).toBe('pulse')
  })

  it('keeps the chosen order when an earlier app opens windows as it mounts', async () => {
    // BASIC opens its screen window from a mount effect, which runs after
    // every startup app has already been launched. It must hand focus back to
    // Pulse, not take it for its own listing.
    act(() => useSettings.setState({ startup: ['basic', 'pulse'] }))
    render(<Desktop />)
    await waitFor(() => expect(appIds()).toContain('basic-screen'))
    expect(appIds().sort()).toEqual(['basic', 'basic-screen', 'pulse'])
    expect(frontApp()).toBe('pulse')
  })

  it('boots to a bare desktop when nothing is ticked', async () => {
    act(() => useSettings.setState({ startup: [] }))
    render(<Desktop />)
    await waitFor(() => expect(deskLabels()).toContain('Trash'))
    expect(windowCount()).toBe(0)
  })

  it('is offered on an app in Tracker, its Deskbar entry and its desktop icon', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.b-window')).toBeTruthy())
    act(() => void launchApp('tracker', { path: '/boot/apps' }))
    await waitFor(() => expect(byText('.tracker-icon', 'Pulse')).toBeTruthy())

    // Tracker: an application gets it, and a folder does not.
    fireEvent.contextMenu(byText('.tracker-icon', 'Pulse')!)
    await waitFor(() => expect(labels()).toContain('Launch at Startup'))
    expect(byText('.b-menu-item', 'Launch at Startup')!.textContent).not.toContain('•')
    fireEvent.click(byText('.b-menu-item', 'Launch at Startup')!)
    expect(useSettings.getState().startup).toEqual(['tracker', 'pulse'])

    // The Deskbar: the Tracker that boot opened shows it ticked, and unticks.
    fireEvent.contextMenu(byText('.b-deskbar-app', 'home')!)
    await waitFor(() => expect(labels()).toContain('Launch at Startup'))
    expect(byText('.b-menu-item', 'Launch at Startup')!.textContent).toContain('•')
    fireEvent.click(byText('.b-menu-item', 'Launch at Startup')!)
    expect(useSettings.getState().startup).toEqual(['pulse'])

    // The desktop's own Terminal icon, which can never be pinned, can still
    // be launched at boot. The home folder opens a folder, not an app.
    fireEvent.contextMenu(byText('.b-desktop-icon', 'Terminal')!)
    await waitFor(() => expect(labels()).toEqual(['Open', 'Launch at Startup']))
    fireEvent.click(byText('.b-menu-item', 'Launch at Startup')!)
    expect(useSettings.getState().startup).toEqual(['pulse', 'terminal'])

    fireEvent.contextMenu(byText('.b-desktop-icon', 'home')!)
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    expect(labels()).not.toContain('Launch at Startup')
  })

  it('is a checklist in Preferences', async () => {
    render(<Desktop />)
    await waitFor(() => expect($('.b-window')).toBeTruthy())
    act(() => void launchApp('preferences'))
    await waitFor(() => expect($('.prefs-startup')).toBeTruthy())

    const box = (name: string) =>
      byText('.prefs-startup .b-control-row', name)!.querySelector<HTMLInputElement>('input')!
    expect(box('Tracker').checked).toBe(true)
    expect(box('Draw').checked).toBe(false)
    // Only what the Be menu lists: no hidden helper windows.
    expect(byText('.prefs-startup .b-control-row', 'About')).toBeUndefined()

    fireEvent.click(box('Draw'))
    fireEvent.click(box('Tracker'))
    expect(useSettings.getState().startup).toEqual(['draw'])
    expect(box('Draw').checked).toBe(true)
    expect(box('Tracker').checked).toBe(false)
  })

  it('keeps the list across a reload, and tells missing from empty', async () => {
    useSettings.getState().setStartup('draw', true)
    useSettings.getState().setStartup('draw', true)
    useSettings.getState().setStartup('tracker', false)
    expect(useSettings.getState().startup).toEqual(['draw'])
    await flush()
    expect((await reboot()).getState().startup).toEqual(['draw'])

    // Unticking everything is a choice, and survives as one.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ startup: [] }))
    expect((await reboot()).getState().startup).toEqual([])

    // A record from before the setting existed boots as it always did.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme: 'light' }))
    expect((await reboot()).getState().startup).toEqual(['tracker'])

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ startup: ['a', 'a', 3, '', 'b'] }))
    expect((await reboot()).getState().startup).toEqual(['a', 'b'])

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ startup: 'draw' }))
    expect((await reboot()).getState().startup).toEqual(['tracker'])
  })
})
