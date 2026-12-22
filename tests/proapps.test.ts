import { describe, expect, it, vi } from 'vitest'

import { createBridge, normaliseApiPath, MAX_API_BODY, type BridgeHost } from '@/lib/packages/bridge'
import { compareVersions, isProOnly, parseManifest, validateManifest } from '@/lib/packages/manifest'
import { buildDocument } from '@/lib/packages/document'
import { encodeText, readPackage, writePackage } from '@/lib/packages/archive'
import type { ApiRequest } from '@/lib/packages/transport'
import type { PackageManifest, Permission } from '@/lib/packages/types'

/**
 * Pro apps (docs/pro-apps.md): the format fields that describe a service, the
 * bridge verb that reaches it, and the version arithmetic Coffee Shop's
 * updates run on. The gateway and the deployer have their own suites under
 * proserver/ and prodeployer/.
 */

const PKG = 'com.example.crm'
const IMAGE = `ghcr.io/example/crm@sha256:${'ab'.repeat(32)}`

const manifest = (over: Partial<PackageManifest> = {}): PackageManifest => ({
  format: 1,
  id: PKG,
  name: 'CRM',
  version: '1.0.0',
  kind: 'sandboxed',
  entry: 'main.js',
  window: { defaultW: 400, defaultH: 300 },
  permissions: ['backend'],
  editions: ['pro'],
  backend: { image: IMAGE, port: 8080, database: true },
  ...over,
})

const errors = (m: PackageManifest) =>
  validateManifest(m)
    .filter((p) => p.severity === 'error')
    .map((p) => p.message)
const warnings = (m: PackageManifest) =>
  validateManifest(m)
    .filter((p) => p.severity === 'warning')
    .map((p) => p.message)

describe('the manifest of a Pro app', () => {
  it('accepts a digest-pinned backend on a Pro-only package', () => {
    expect(errors(manifest())).toEqual([])
    expect(warnings(manifest())).toEqual([])
    expect(isProOnly(manifest())).toBe(true)
  })

  it('round-trips editions and backend through the archive exactly', () => {
    const m = manifest({ backend: { image: IMAGE, port: 8080, database: true, health: '/ready', schemaVersion: 2 } })
    const back = readPackage(writePackage({ manifest: m, files: { 'main.js': encodeText('') } })).manifest
    expect(back).toEqual(m)
  })

  it('leaves both fields out of a plain package', () => {
    const m = parseManifest(JSON.stringify({ format: 1, id: 'a.b', name: 'x', version: '1', kind: 'sandboxed' }))
    expect('editions' in m).toBe(false)
    expect('backend' in m).toBe(false)
    expect(isProOnly(m)).toBe(false)
  })

  it('refuses a backend on a package that is not for Pro', () => {
    expect(errors(manifest({ editions: undefined }))).toContainEqual(expect.stringMatching(/must list "pro"/))
    expect(errors(manifest({ editions: ['desktop'] }))).toContainEqual(expect.stringMatching(/must list "pro"/))
  })

  it('refuses an image named by tag rather than digest', () => {
    for (const image of ['ghcr.io/example/crm:latest', 'ghcr.io/example/crm', 'crm@sha256:short', '']) {
      expect(errors(manifest({ backend: { image, port: 8080, database: false } }))).toContainEqual(
        expect.stringMatching(/pinned by digest/),
      )
    }
  })

  it('refuses a bad port, health path or edition', () => {
    expect(errors(manifest({ backend: { image: IMAGE, port: 0, database: false } }))).toContainEqual(
      expect.stringMatching(/port/),
    )
    expect(errors(manifest({ backend: { image: IMAGE, port: 80, database: false, health: 'http://x' } }))).toContainEqual(
      expect.stringMatching(/health/),
    )
    expect(errors(manifest({ editions: ['enterprise' as never] }))).toContainEqual(expect.stringMatching(/edition/))
    expect(errors(manifest({ editions: [], backend: undefined, permissions: [] }))).toContainEqual(
      expect.stringMatching(/names no edition/),
    )
  })

  it('warns when the backend and the permission do not go together', () => {
    expect(warnings(manifest({ permissions: [] }))).toContainEqual(expect.stringMatching(/does not ask/))
    expect(warnings(manifest({ backend: undefined }))).toContainEqual(expect.stringMatching(/describes no backend/))
  })

  it('treats a package listing both editions as not Pro only', () => {
    expect(isProOnly({ editions: ['desktop', 'pro'] })).toBe(false)
    expect(isProOnly({})).toBe(false)
  })
})

describe('compareVersions', () => {
  it('compares numerically, segment by segment', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1)
  })

  it('puts a pre-release before its release', () => {
    expect(compareVersions('1.2.0-beta', '1.2.0')).toBe(-1)
    expect(compareVersions('1.2.0', '1.2.0-rc.1')).toBe(1)
    expect(compareVersions('1.2.0-alpha', '1.2.0-beta')).toBe(-1)
  })

  it('orders numeric pre-release identifiers numerically', () => {
    expect(compareVersions('1.2.0-rc.10', '1.2.0-rc.2')).toBe(1)
    expect(compareVersions('1.2.0-2', '1.2.0-10')).toBe(-1)
    expect(compareVersions('1.2.0-1', '1.2.0-alpha')).toBe(-1)
    expect(compareVersions('1.2.0-rc', '1.2.0-rc.1')).toBe(-1)
    expect(compareVersions('1.2.0-rc.1', '1.2.0-rc.1')).toBe(0)
  })

  it('claims no update across something it cannot read', () => {
    expect(compareVersions('banana', '1.0.0')).toBe(0)
  })
})

describe('normaliseApiPath', () => {
  it('roots and tidies a relative path, keeping the query', () => {
    expect(normaliseApiPath('companies')).toBe('/companies')
    expect(normaliseApiPath('/companies/12')).toBe('/companies/12')
    expect(normaliseApiPath('companies//12/')).toBe('/companies/12')
    expect(normaliseApiPath('companies?q=bean&page=2')).toBe('/companies?q=bean&page=2')
    expect(normaliseApiPath('companies#top')).toBe('/companies')
  })

  it('refuses anything that is not a path on the service', () => {
    for (const path of [
      '../admin',
      'companies/../../x',
      '%2e%2e/x',
      'a/%2E%2E/b',
      'a%2fb',
      'https://evil.example/x',
      '//evil.example/x',
      'javascript:alert(1)',
      'a\\b',
      'a b',
      'a\nb',
      '',
      'x'.repeat(2000),
      42,
      null,
    ]) {
      expect(normaliseApiPath(path), String(path)).toBeNull()
    }
  })
})

function hostWithApi(answer = { status: 200, contentType: 'application/json', body: '{"ok":true}' }) {
  const requests: Array<{ pkgId: string; request: ApiRequest }> = []
  const host: BridgeHost = {
    setTitle: () => undefined,
    close: () => undefined,
    alert: async () => 0,
    readFile: () => undefined,
    writeFile: () => undefined,
    listDir: () => [],
    removeFile: () => false,
    openPanel: async () => null,
    savePanel: async () => null,
    setMenus: () => undefined,
    popupMenu: async () => null,
    pressed: () => undefined,
    key: () => undefined,
    setDirty: () => undefined,
    discarded: () => undefined,
    saving: () => undefined,
    saved: () => undefined,
    apiRequest: async (pkgId, request) => {
      requests.push({ pkgId, request })
      return answer
    },
  }
  return { host, requests }
}

const call = (permissions: Permission[], host: BridgeHost, msg: Record<string, unknown>) =>
  createBridge({ pkgId: PKG, permissions }, host)({ id: 1, verb: 'api.request', ...msg })

describe('the api.request verb', () => {
  it('sends a normalised request for the package itself, and hands back the answer', async () => {
    const { host, requests } = hostWithApi()
    const reply = await call(['backend'], host, { method: 'post', path: 'companies', body: '{"name":"Acme"}' })
    expect(reply).toEqual({ id: 1, ok: true, value: { status: 200, contentType: 'application/json', body: '{"ok":true}' } })
    expect(requests).toEqual([
      {
        pkgId: PKG,
        request: { method: 'POST', path: '/companies', body: '{"name":"Acme"}', contentType: 'application/json' },
      },
    ])
  })

  it('is refused without the permission, before anything is sent', async () => {
    const { host, requests } = hostWithApi()
    const reply = await call(['fs'], host, { method: 'GET', path: 'companies' })
    expect(reply.ok).toBe(false)
    expect(reply.error).toMatch(/did not ask to reach a service/)
    expect(requests).toEqual([])
  })

  it('says it needs Pro when the host has no transport -- the desktop edition', async () => {
    const { host } = hostWithApi()
    delete host.apiRequest
    const reply = await call(['backend'], host, { method: 'GET', path: 'companies' })
    expect(reply.error).toMatch(/needs BeanWeb Pro/)
  })

  it('refuses a path that leaves the service, a strange method, and an oversized body', async () => {
    const { host, requests } = hostWithApi()
    expect((await call(['backend'], host, { method: 'GET', path: '../../admin/users' })).ok).toBe(false)
    expect((await call(['backend'], host, { method: 'CONNECT', path: 'x' })).ok).toBe(false)
    expect((await call(['backend'], host, { method: 'POST', path: 'x', body: 'a'.repeat(MAX_API_BODY + 1) })).ok).toBe(false)
    expect((await call(['backend'], host, { method: 'POST', path: 'x', body: { not: 'a string' } })).ok).toBe(false)
    expect(requests).toEqual([])
  })

  it('refuses an answer too large to hand to the frame', async () => {
    const { host } = hostWithApi({ status: 200, contentType: 'text/plain', body: 'x'.repeat(1024 * 1024 + 1) })
    expect((await call(['backend'], host, { method: 'GET', path: 'x' })).error).toMatch(/larger than/)
  })

  it('keeps an explicit content type only when it is one', async () => {
    const { host, requests } = hostWithApi()
    await call(['backend'], host, { method: 'PUT', path: 'x', body: 'a,b', contentType: 'text/csv; charset=utf-8' })
    await call(['backend'], host, { method: 'PUT', path: 'x', body: 'a', contentType: 'text/html\r\nX-Evil: 1' })
    expect(requests.map((r) => r.request.contentType)).toEqual(['text/csv; charset=utf-8', 'application/json'])
  })
})

describe('the guest shim', () => {
  it('offers bw.api to a package', () => {
    const doc = buildDocument(manifest(), { 'main.js': encodeText('') })
    expect(doc).toContain("call('api.request'")
    expect(doc).toContain('connect-src \'none\'')
  })
})

describe('the Pro client for apps', () => {
  it('sends a package request to the gateway under the package id, with the session cookie', async () => {
    const { appApi } = await import('@/pro/appApi')
    const fetchMock = vi.fn(async () => new Response('{"rows":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const res = await appApi(PKG, { method: 'POST', path: '/companies?x=1', body: '{}', contentType: 'application/json' })
      expect(res).toEqual({ status: 200, contentType: 'application/json', body: '{"rows":[]}' })
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe(`/api/pro/apps/${PKG}/companies?x=1`)
      expect(init.method).toBe('POST')
      expect(init.credentials).toBe('same-origin')
      expect(init.body).toBe('{}')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reads the service list defensively', async () => {
    const { parseServices } = await import('@/pro/orgApps')
    const services = parseServices({
      apps: [
        { id: PKG, status: 'running', version: '1.0.0', previousVersion: '0.9.0' },
        { id: 'bad.status', status: 'exploded', version: '1' },
        { status: 'running' },
        'nonsense',
      ],
    })
    expect([...services.keys()]).toEqual([PKG])
    expect(services.get(PKG)).toEqual({ status: 'running', version: '1.0.0', desiredVersion: null, previousVersion: '0.9.0' })
    expect(parseServices(null).size).toBe(0)
  })
})
