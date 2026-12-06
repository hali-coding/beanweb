import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps'

import { Desktop } from '@/shell/Desktop'
import { encodeText, writePackage } from '@/lib/packages/archive'
import { BASE_URL } from '@/lib/packages/coffeeshop'
import { installPackage } from '@/lib/packages/install'
import { getApp, unregisterApp } from '@/apps/registry'
import type { PackageManifest } from '@/lib/packages/types'
import { usePackages } from '@/store/packages'

/**
 * Coffee Shop in the desktop edition, against a catalogue that holds a Pro
 * app: the *Pro only* tag, the install it refuses, and pending updates for
 * ordinary packages. The Pro edition's side -- services, admin deploys, an
 * update held back until the service catches up -- is
 * tests/coffeeshop-pro-edition.test.tsx, which mocks the edition flag.
 */

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const byText = <T extends Element = HTMLElement>(sel: string, text: string) =>
  $$<T>(sel).find((n) => n.textContent?.includes(text))!
const alertButton = (label: string) =>
  $$<HTMLButtonElement>('.b-alert-buttons .b-button').find((b) => b.textContent === label)!

const launch = async () => {
  const before = $$('.b-window').length
  fireEvent.pointerDown($('.b-deskbar-logo')!, { button: 0 })
  await waitFor(() => expect($('.b-menu')).toBeTruthy())
  fireEvent.click(byText('.b-menu-item', 'Coffee Shop'))
  await waitFor(() => expect($$('.b-window')).toHaveLength(before + 1))
}

const PAINT = 'com.example.beanpaint'
const CRM = 'com.example.crm'
const IMAGE = `ghcr.io/example/crm@sha256:${'c'.repeat(64)}`

function bytes(over: Partial<PackageManifest>): Uint8Array {
  return writePackage({
    manifest: {
      format: 1,
      id: PAINT,
      name: 'Bean Paint',
      version: '1.0.0',
      kind: 'sandboxed',
      entry: 'main.js',
      window: { defaultW: 400, defaultH: 300 },
      permissions: [],
      ...over,
    },
    files: { 'main.js': encodeText('') },
  })
}

const listing = (id: string, name: string, version: string, extra: object = {}) => ({
  id,
  name,
  version,
  kind: 'sandboxed',
  ...extra,
})

function catalogue(rows: object[], downloads: Record<string, Uint8Array>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === `${BASE_URL}/packages`) return new Response(JSON.stringify(rows))
      for (const [id, b] of Object.entries(downloads)) {
        if (url === `${BASE_URL}/packages/${id}/download`) return new Response(new Uint8Array(b))
      }
      return new Response('not found', { status: 404 })
    }),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const id of [PAINT, CRM]) if (getApp(id)) unregisterApp(id)
  usePackages.setState({ installed: [] })
})

describe('a Pro app in the desktop edition', () => {
  it('is tagged Pro only, and cannot be installed', async () => {
    catalogue(
      [
        listing(CRM, 'Mini CRM', '1.0.0', { editions: ['pro'], hasBackend: true }),
        listing(PAINT, 'Bean Paint', '1.0.0'),
      ],
      {},
    )
    render(<Desktop />)
    await launch()
    await waitFor(() => expect(byText('.coffeeshop-card', 'Mini CRM')).toBeTruthy())

    expect(byText('.coffeeshop-card', 'Mini CRM').querySelector('.coffeeshop-badge--pro')?.textContent).toBe('Pro only')
    expect(byText('.coffeeshop-card', 'Bean Paint').querySelector('.coffeeshop-badge--pro')).toBeNull()

    fireEvent.click(byText('.coffeeshop-card', 'Mini CRM'))
    await waitFor(() => expect($('.coffeeshop-why')).toBeTruthy())
    expect($('.coffeeshop-why')?.textContent).toMatch(/needs BeanWeb Pro/)
    expect(byText<HTMLButtonElement>('.coffeeshop-actions .b-button', 'Install').disabled).toBe(true)
    // The desktop has no organisation and shows no service line.
    expect($('.coffeeshop-service')).toBeNull()
  })

  it('is refused at install even when it arrives as an upload', async () => {
    render(<Desktop />)
    const pending = installPackage(
      bytes({
        id: CRM,
        name: 'Mini CRM',
        editions: ['pro'],
        permissions: ['backend'],
        backend: { image: IMAGE, port: 8080, database: true },
      }),
      'upload',
    )
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    expect($('.b-alert')?.textContent).toMatch(/needs BeanWeb Pro/)
    fireEvent.click(alertButton('OK'))
    expect((await pending).error).toMatch(/needs BeanWeb Pro/)
    expect(getApp(CRM)).toBeUndefined()
  })
})

describe('pending updates', () => {
  async function installOld() {
    catalogue([], {})
    const pending = installPackage(bytes({ version: '1.0.0' }), 'coffeeshop')
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    fireEvent.click(alertButton('Install'))
    await pending
  }

  it('are counted on the Installed tab and marked on the row and the card', async () => {
    render(<Desktop />)
    await installOld()
    catalogue([listing(PAINT, 'Bean Paint', '1.2.0')], { [PAINT]: bytes({ version: '1.2.0' }) })
    await launch()

    await waitFor(() => expect($('.coffeeshop-tab-count')?.textContent).toBe('1'))
    expect(byText('.coffeeshop-card', 'Bean Paint').querySelector('.coffeeshop-badge')?.textContent).toBe('Update')

    fireEvent.click(byText('.coffeeshop-tab', 'Installed'))
    const row = byText('.coffeeshop-row', 'Bean Paint')
    expect(row.textContent).toMatch(/1\.0\.0 → 1\.2\.0/)
    expect(row.querySelector('.coffeeshop-badge--row')?.textContent).toBe('Update available')
  })

  it('updates in place through the normal confirmation', async () => {
    render(<Desktop />)
    await installOld()
    catalogue([listing(PAINT, 'Bean Paint', '1.2.0')], { [PAINT]: bytes({ version: '1.2.0' }) })
    await launch()
    await waitFor(() => expect($('.coffeeshop-tab-count')).toBeTruthy())

    fireEvent.click(byText('.coffeeshop-tab', 'Installed'))
    fireEvent.click(byText('.coffeeshop-row', 'Bean Paint'))
    fireEvent.click(byText('.coffeeshop-actions .b-button', 'Update'))
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    expect($('.b-alert')?.textContent).toMatch(/replaces the installed version 1\.0\.0/)
    fireEvent.click(alertButton('Replace'))

    await waitFor(() => expect(usePackages.getState().get(PAINT)?.manifest.version).toBe('1.2.0'))
    await waitFor(() => expect($('.coffeeshop-tab-count')).toBeNull())
    expect($('.coffeeshop-badge--row')).toBeNull()
  })

  it('stay counted while the search narrows Browse to something else', async () => {
    render(<Desktop />)
    await installOld()
    catalogue([listing(PAINT, 'Bean Paint', '1.2.0')], {})
    await launch()
    await waitFor(() => expect($('.coffeeshop-tab-count')?.textContent).toBe('1'))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('[]')))
    fireEvent.change($('.coffeeshop-search input')!, { target: { value: 'zzz' } })
    fireEvent.submit($('.coffeeshop-search')!)
    await waitFor(() => expect($('.coffeeshop-grid')).toBeFalsy())
    expect($('.coffeeshop-tab-count')?.textContent).toBe('1')
  })

  it('are not offered for an older or equal catalogue version', async () => {
    render(<Desktop />)
    await installOld()
    catalogue([listing(PAINT, 'Bean Paint', '1.0.0')], {})
    await launch()
    await waitFor(() => expect(byText('.coffeeshop-card', 'Bean Paint')).toBeTruthy())
    expect($('.coffeeshop-tab-count')).toBeNull()
    expect(byText('.coffeeshop-card', 'Bean Paint').querySelector('.coffeeshop-badge')?.textContent).toBe('Installed')
  })
})
