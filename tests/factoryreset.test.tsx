// Packages keep their payload in IndexedDB, which jsdom does not have.
import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps' // side-effect: registers every app

import { Desktop } from '@/shell/Desktop'
import { getApp, launchApp, unregisterApp } from '@/apps/registry'
import { encodeText, writePackage } from '@/lib/packages/archive'
import { installPackage, stubPath } from '@/lib/packages/install'
import { factoryReset as wipe } from '@/lib/disk'
import type { PackageManifest } from '@/lib/packages/types'
import { markComplete, readProgress } from '@/lib/beanchallenge/progress'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'
import { readPayload, usePackages } from '@/store/packages'
import { DEFAULT_CLOCK, useSettings } from '@/store/settings'
import { DEFAULT_MODEL } from '@/lib/models'

/**
 * Factory reset: the Restart sequence with a wipe at the bottom. Every piece of
 * state that outlives a reload is pushed off its default first, so a store the
 * wipe forgets fails here rather than surviving a reset in front of someone.
 *
 * Real timers: the sequence is paced by the Shutdown view's interval, and the
 * package payload lives behind fake-indexeddb, which schedules on its own.
 */

/*
 * A gate on the payload write, so a test can hold an approved install open
 * across the wipe. Passes straight through unless a test closes it.
 */
const gate = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  entered: false,
}))
vi.mock('@/store/packages', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/packages')>()
  return {
    ...real,
    writePayload: async (...args: Parameters<typeof real.writePayload>) => {
      gate.entered = true
      if (gate.hold) await gate.hold
      return real.writePayload(...args)
    },
  }
})

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const byText = <T extends Element = HTMLElement>(sel: string, text: string) =>
  $$<T>(sel).find((n) => n.textContent?.includes(text))!
const alertButton = (label: string) =>
  $$<HTMLButtonElement>('.b-alert-buttons .b-button').find((b) => b.textContent === label)!
const titles = () => $$('.b-window-title').map((n) => n.textContent)

const PKG = 'com.example.resetme'
const OTHER_CLOCK = DEFAULT_CLOCK === '12h' ? '24h' : '12h'

function pkgBytes() {
  const manifest: PackageManifest = {
    format: 1,
    id: PKG,
    name: 'Reset Me',
    version: '1.0.0',
    kind: 'sandboxed',
    entry: 'main.js',
    window: { defaultW: 300, defaultH: 200 },
    permissions: [],
  }
  return writePackage({ manifest, files: { 'main.js': encodeText('') } })
}

/** Every persisted thing off its default, through the same calls the UI makes. */
async function dirtyEverything() {
  const pending = installPackage(pkgBytes(), 'upload')
  await waitFor(() => expect(alertButton('Install')).toBeTruthy())
  fireEvent.click(alertButton('Install'))
  await pending
  expect(getApp(PKG)).toBeTruthy()

  useFs.getState().write('/boot/home/scratch.txt', 'temporary')
  const s = useSettings.getState()
  s.setTheme('dark')
  s.setClock(OTHER_CLOCK)
  s.setTrackerView('list')
  s.pinApp('pulse')
  // Pulse instead of the home Tracker, so a reboot that read the list from
  // before the wipe would open the wrong window rather than merely one more.
  s.setStartup('tracker', false)
  s.setStartup('pulse', true)
  s.setModel('claude-opus-5')
  s.setApiKey('sk-ant-forget-me')
  markComplete('builtin', 'first')
}

/** Opens Preferences, presses Factory Reset and answers the confirmation. */
async function factoryReset(answer: 'Reset' | 'Cancel') {
  act(() => void launchApp('preferences'))
  await waitFor(() => expect($('.prefs')).toBeTruthy())
  fireEvent.click(byText('.prefs .b-button', 'Factory Reset'))
  await waitFor(() => expect($('.b-alert')).toBeTruthy())
  fireEvent.click(alertButton(answer))
}

describe('factory reset', () => {
  it('names everything it will discard before doing any of it', async () => {
    render(<Desktop />)
    await dirtyEverything()
    await factoryReset('Cancel')
    await waitFor(() => expect($('.b-alert')).toBeNull())

    expect(useDesktop.getState().shutdown).toBeNull()
    expect(useFs.getState().nodes['/boot/home/scratch.txt']).toBeTruthy()
    expect(useSettings.getState()).toMatchObject({ theme: 'dark', pinned: ['pulse'], startup: ['pulse'] })
    expect(getApp(PKG)).toBeTruthy()

    unregisterApp(PKG)
  })

  it('quits every window, restores every default, and boots on home', async () => {
    render(<Desktop />)
    await dirtyEverything()
    act(() => void launchApp('tetris'))

    await factoryReset('Reset')
    expect($('.b-alert-text')).toBeNull()
    await waitFor(() => expect($('.b-shutdown .b-window-title')?.textContent).toBe('Factory Reset'))

    // Comes back up on a single home Tracker once the wipe has run.
    await waitFor(() => expect($('.b-shutdown')).toBeNull(), { timeout: 5000 })
    expect(titles()).toEqual(['home'])

    // The disk.
    expect(useFs.getState().nodes['/boot/home/scratch.txt']).toBeUndefined()
    // Every setting, the key included.
    expect(useSettings.getState()).toMatchObject({
      apiKey: '',
      model: DEFAULT_MODEL,
      theme: 'light',
      clock: DEFAULT_CLOCK,
      trackerView: 'icon',
      pinned: [],
      startup: ['tracker'],
    })
    // The package: registration, index and payload.
    expect(getApp(PKG)).toBeUndefined()
    expect(usePackages.getState().installed).toEqual([])
    expect(await readPayload(PKG)).toBeNull()
    // The game.
    expect(readProgress()).toEqual({})

    // And what reaches the disk once the debounce has run.
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('beanweb.settings.v1') ?? '{}')
      expect(stored).toMatchObject({
        key: null,
        theme: 'light',
        trackerView: 'icon',
        pinned: [],
        startup: ['tracker'],
      })
    })
    expect(JSON.parse(localStorage.getItem('beanweb.packages.v1') ?? '{}').installed).toEqual([])
  })

  it('wipes nothing when an app with unsaved work refuses to quit', async () => {
    render(<Desktop />)
    useFs.getState().write('/boot/home/scratch.txt', 'temporary')
    useSettings.getState().setTheme('dark')

    act(() => void launchApp('styledit'))
    await waitFor(() => expect($('.sedit-area')).toBeTruthy())
    fireEvent.change($('.sedit-area')!, { target: { value: 'unsaved words' } })

    await factoryReset('Reset')
    // StyledEdit asks about its document; keeping it stops the whole reset.
    await waitFor(() => expect(alertButton("Don't save")).toBeTruthy(), { timeout: 5000 })
    fireEvent.click(alertButton('Cancel'))

    await waitFor(() => expect(useDesktop.getState().shutdown).toBeNull())
    expect($('.sedit-area')).toBeTruthy()
    expect(useFs.getState().nodes['/boot/home/scratch.txt']).toBeTruthy()
    expect(useSettings.getState().theme).toBe('dark')
  })

  it('drops an approved install whose payload is still being written', async () => {
    render(<Desktop />)
    let release!: () => void
    gate.hold = new Promise((r) => (release = r))
    gate.entered = false
    try {
      const pending = installPackage(pkgBytes(), 'upload')
      await waitFor(() => expect(alertButton('Install')).toBeTruthy())
      fireEvent.click(alertButton('Install'))
      await waitFor(() => expect(gate.entered).toBe(true))

      // The wipe starts while the payload is mid-write, then the write lands.
      const wiping = wipe()
      release()
      expect(await pending).toEqual({})
      await wiping
    } finally {
      gate.hold = null
    }

    expect(getApp(PKG)).toBeUndefined()
    expect(usePackages.getState().installed).toEqual([])
    expect(await readPayload(PKG)).toBeNull()
    expect(useFs.getState().nodes[stubPath('Reset Me', PKG)]).toBeUndefined()
  })

  it('puts a dragged desktop icon back in the column', async () => {
    render(<Desktop />)
    const trash = () => byText('.b-desktop-icon', 'Trash')
    const home = trash().style.transform

    fireEvent.pointerDown(trash(), { button: 0, clientX: 30, clientY: 330 })
    fireEvent.pointerMove(window, { clientX: 400, clientY: 330 })
    fireEvent.pointerUp(window)
    await waitFor(() => expect(trash().style.transform).not.toBe(home))

    await factoryReset('Reset')
    await waitFor(() => expect($('.b-shutdown')).toBeNull(), { timeout: 5000 })
    expect(trash().style.transform).toBe(home)
  })
})
