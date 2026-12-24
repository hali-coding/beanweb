import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// The Pro edition, as far as Coffee Shop can tell. Hoisted above the imports.
vi.mock('@/lib/edition', () => ({ EDITION: 'pro', isPro: true }))

import '@/apps'
import { Desktop } from '@/shell/Desktop'
import { encodeText, writePackage } from '@/lib/packages/archive'
import { BASE_URL } from '@/lib/packages/coffeeshop'
import { installPackage } from '@/lib/packages/install'
import { setOrgApps, type OrgAppService, type OrgApps } from '@/lib/packages/orgApps'
import { OPEN_POLICY, setPolicy } from '@/lib/policy'
import { getApp, unregisterApp } from '@/apps/registry'
import type { PackageManifest } from '@/lib/packages/types'
import { usePackages } from '@/store/packages'

/**
 * Coffee Shop in BeanWeb Pro with a Pro app in the catalogue: the service
 * line, the frontend held back until the organisation's service is at least
 * its version, and the admin's Service menu. The org apps seam is faked;
 * proserver's suite covers the routes behind it.
 */

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const byText = <T extends Element = HTMLElement>(sel: string, text: string) =>
  $$<T>(sel).find((n) => n.textContent?.includes(text))!
const alertButton = (label: string) =>
  $$<HTMLButtonElement>('.b-alert-buttons .b-button').find((b) => b.textContent === label)!

const CRM = 'com.example.crm'
const IMAGE = `ghcr.io/example/crm@sha256:${'d'.repeat(64)}`

const crmBytes = (version: string) =>
  writePackage({
    manifest: {
      format: 1,
      id: CRM,
      name: 'Mini CRM',
      version,
      kind: 'sandboxed',
      entry: 'main.js',
      window: { defaultW: 400, defaultH: 300 },
      permissions: ['backend'],
      editions: ['pro'],
      backend: { image: IMAGE, port: 8080, database: true },
    } satisfies PackageManifest,
    files: { 'main.js': encodeText('') },
  })

function catalogue(version: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === `${BASE_URL}/packages`) {
        return new Response(
          JSON.stringify([
            { id: CRM, name: 'Mini CRM', version, kind: 'sandboxed', editions: ['pro'], hasBackend: true },
          ]),
        )
      }
      if (url === `${BASE_URL}/packages/${CRM}/download`) return new Response(new Uint8Array(crmBytes(version)))
      return new Response('not found', { status: 404 })
    }),
  )
}

function fakeOrg(initial: OrgAppService | null) {
  let current = initial
  const calls: string[] = []
  const org: OrgApps = {
    list: async () => new Map(current ? [[CRM, current]] : []),
    deploy: async (id) => {
      calls.push(`deploy:${id}`)
      current = { version: current?.version ?? null, status: 'pending', desiredVersion: '1.1.0' }
    },
    rollback: async (id) => void calls.push(`rollback:${id}`),
    stop: async (id) => void calls.push(`stop:${id}`),
  }
  setOrgApps(org)
  return { calls, set: (s: OrgAppService | null) => (current = s) }
}

const asUser = (admin: boolean) =>
  setPolicy({ ...OPEN_POLICY, user: { name: 'ada', displayName: 'Ada', groups: [], admin, capabilities: admin ? ['services.manage'] : [] } })

async function launch() {
  render(<Desktop />)
  const before = $$('.b-window').length
  fireEvent.pointerDown($('.b-deskbar-logo')!, { button: 0 })
  await waitFor(() => expect($('.b-menu')).toBeTruthy())
  fireEvent.click(byText('.b-menu-item', 'Coffee Shop'))
  await waitFor(() => expect($$('.b-window')).toHaveLength(before + 1))
  await waitFor(() => expect(byText('.coffeeshop-card', 'Mini CRM')).toBeTruthy())
  fireEvent.click(byText('.coffeeshop-card', 'Mini CRM'))
}

const installButton = () =>
  $$<HTMLButtonElement>('.coffeeshop-actions .b-button').find((b) => /Install|Update…|Reinstall/.test(b.textContent ?? '') && !/Service/.test(b.textContent ?? ''))!

beforeEach(() => asUser(false))

afterEach(() => {
  vi.unstubAllGlobals()
  if (getApp(CRM)) unregisterApp(CRM)
  usePackages.setState({ installed: [] })
})

describe('a Pro app for a user', () => {
  it('cannot be installed before the organisation deploys its service', async () => {
    catalogue('1.0.0')
    fakeOrg(null)
    await launch()
    await waitFor(() => expect($('.coffeeshop-service')?.textContent).toBe('Not deployed'))
    expect($('.coffeeshop-why')?.textContent).toMatch(/Ask your administrator to deploy/)
    expect(installButton().disabled).toBe(true)
    // Not an admin: no Service menu, no deploy button.
    expect(byText('.b-window--active .b-menubar-item', 'Service')).toBeUndefined()
    expect(byText('.coffeeshop-actions .b-button', 'Deploy Service')).toBeUndefined()
  })

  it('installs once the service is running at that version', async () => {
    catalogue('1.0.0')
    fakeOrg({ version: '1.0.0', status: 'running' })
    await launch()
    await waitFor(() => expect($('.coffeeshop-service')?.textContent).toBe('Running version 1.0.0'))
    expect($('.coffeeshop-why')).toBeNull()
    expect(installButton().disabled).toBe(false)
  })

  it('holds an update back until the service has caught up', async () => {
    catalogue('1.0.0')
    fakeOrg({ version: '1.0.0', status: 'running' })
    render(<Desktop />)
    const pending = installPackage(crmBytes('1.0.0'), 'coffeeshop')
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    fireEvent.click(alertButton('Install'))
    await pending
    cleanup()

    catalogue('1.1.0')
    const org = fakeOrg({ version: '1.0.0', status: 'running' })
    await launch()
    await waitFor(() => expect($('.coffeeshop-why')?.textContent).toMatch(/update its service to version 1\.1\.0/))
    expect(installButton().disabled).toBe(true)
    // Waiting on someone else is not an update the user can take, so it is not counted.
    expect($('.coffeeshop-tab-count')).toBeNull()

    fireEvent.click(byText('.coffeeshop-tab', 'Installed'))
    expect(byText('.coffeeshop-row', 'Mini CRM').textContent).toMatch(/waiting for your administrator/)

    // The admin updates the service; the next read lets the user through.
    org.set({ version: '1.1.0', status: 'running', previousVersion: '1.0.0' })
    fireEvent.click(byText('.coffeeshop-tab', 'Browse'))
    fireEvent.pointerDown(byText('.b-window--active .b-menubar-item', 'File'))
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    fireEvent.click(byText('.b-menu-item', 'Refresh Catalogue'))
    await waitFor(() => expect($('.coffeeshop-tab-count')?.textContent).toBe('1'))
  })
})

describe('a Pro app for an admin', () => {
  beforeEach(() => asUser(true))

  it('deploys the service from Coffee Shop after a confirmation', async () => {
    catalogue('1.1.0')
    const org = fakeOrg(null)
    await launch()
    await waitFor(() => expect(byText('.coffeeshop-actions .b-button', 'Deploy Service')).toBeTruthy())
    // Told the way through, not to ask an administrator who is themselves.
    expect($('.coffeeshop-why')?.textContent).toMatch(/Deploy its service for your organisation first/)
    fireEvent.click(byText('.coffeeshop-actions .b-button', 'Deploy Service'))
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    expect($('.b-alert')?.textContent).toMatch(/Deploy Mini CRM 1\.1\.0 for everyone/)
    expect($('.b-alert')?.textContent).toMatch(/never deletes that data/)
    fireEvent.click(alertButton('Deploy'))
    await waitFor(() => expect(org.calls).toEqual([`deploy:${CRM}`]))
    await waitFor(() => expect($('.coffeeshop-service')?.textContent).toBe('Being deployed…'))
  })

  it('offers an update when the catalogue is ahead, and a rollback when there is a previous version', async () => {
    catalogue('1.1.0')
    const org = fakeOrg({ version: '1.0.0', status: 'running', previousVersion: '0.9.0' })
    await launch()
    await waitFor(() => expect(byText('.coffeeshop-actions .b-button', 'Update Service')).toBeTruthy())

    fireEvent.pointerDown(byText('.b-window--active .b-menubar-item', 'Service'))
    await waitFor(() => expect($('.b-menu')).toBeTruthy())
    const rollback = byText<HTMLButtonElement>('.b-menu-item', 'Roll Back to 0.9.0')
    expect(rollback.disabled).toBe(false)
    fireEvent.click(rollback)
    await waitFor(() => expect($('.b-alert')).toBeTruthy())
    fireEvent.click(alertButton('Roll Back'))
    await waitFor(() => expect(org.calls).toEqual([`rollback:${CRM}`]))
  })

  it('shows why the last change failed', async () => {
    catalogue('1.1.0')
    fakeOrg({ version: '1.0.0', status: 'failed', detail: 'migration 003 failed: column exists', desiredVersion: '1.1.0' })
    await launch()
    await waitFor(() => expect($('.coffeeshop-service')?.textContent).toMatch(/the last change failed/))
    expect($('.coffeeshop-service-detail')?.textContent).toMatch(/migration 003 failed/)
  })
})
