import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

test('a build without BeanContainer runs, and cannot be told to have it', async () => {
  const from = fileURLToPath(new URL('..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'proserver-'))
  try {
    // What the Dockerfile leaves with WITH_BEANCONTAINER=false.
    cpSync(from, dir, { recursive: true, filter: (f) => !/node_modules|containers\.mjs$|[\\/]\.env/.test(f.slice(from.length)) })
    symlinkSync(join(from, 'node_modules'), join(dir, 'node_modules'), 'junction')
    const load = (name) => import(pathToFileURL(join(dir, name)).href)
    const { loadConfig, HAS_CONTAINERS } = await load('config.mjs')
    assert.equal(HAS_CONTAINERS, false)
    const env = { PUBLIC_ORIGIN: 'http://x.test', SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', AUTH_PROVIDERS: 'local' }
    const config = loadConfig(env)
    assert.throws(() => loadConfig({ ...env, BEANCONTAINER: 'on', CONTAINER_SECRET: 's'.repeat(40) }), /built without it/)
    const { createApp } = await load('app.mjs')
    assert.equal(typeof createApp({ config, pool: null, providers: new Map() }), 'function')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
