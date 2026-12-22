import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { packageIcon } from '@/apps/packageApp'
import { AppIcon } from '@/lib/icons'
import { readPackage } from '@/lib/packages/archive'
import { errorsIn, validatePackage } from '@/lib/packages/manifest'
import { MAX_PACKAGE_BYTES } from '@/lib/packages/types'

/**
 * The sample packages in `pkgs/` are built by their own script, with no
 * dependency on `src/`. That independence is the point of them, and it is also
 * how they could quietly stop being installable -- nothing else here would
 * notice. So the build runs, and its output goes through the same reader
 * Coffee Shop uses.
 */

const ROOT = join(__dirname, '..')
const build = (name: string) =>
  execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), name], { cwd: ROOT })

const bytesOf = (id: string) => new Uint8Array(readFileSync(join(ROOT, 'pkgs', 'dist', `${id}.pkg`)))

describe('pkgs/iconedit', () => {
  const id = 'com.beanweb.iconedit'

  it('builds a package Coffee Shop accepts', () => {
    build('iconedit')
    const bytes = bytesOf(id)
    expect(bytes.byteLength).toBeLessThan(MAX_PACKAGE_BYTES)

    const contents = readPackage(bytes)
    expect(contents.manifest.id).toBe(id)
    expect(contents.manifest.name).toBe('IconEdit')
    expect(errorsIn(validatePackage(contents))).toEqual([])
  })

  it('carries its entry, icon and manifest and nothing else', () => {
    build('iconedit')
    expect(Object.keys(readPackage(bytesOf(id)).files).sort()).toEqual([
      'icon.svg',
      'main.js',
      'manifest.json',
    ])
  })

  it('builds byte-identically twice', () => {
    // Entry mtimes are pinned in pkgs/build.mjs for the same reason they are
    // in archive.ts. If this fails the clock has leaked into the build.
    build('iconedit')
    const first = bytesOf(id)
    build('iconedit')
    expect(Array.from(bytesOf(id))).toEqual(Array.from(first))
  })

  it('claims .bicon, so Tracker opens one with it', () => {
    build('iconedit')
    const { manifest } = readPackage(bytesOf(id))
    expect(manifest.extensions).toEqual(['.bicon'])
    // Only what the user picks: it keeps nothing of its own.
    expect(manifest.permissions).toEqual(['documents'])
    expect(manifest.documents).toEqual(['.bicon', '.svg'])
  })
})

/**
 * `init` writes a directory; `build` packs it; Coffee Shop reads it. The
 * scaffold is only worth having if that whole line still holds, so the test
 * walks it end to end rather than asserting on the files it wrote.
 *
 * Everything lands in a temp directory: the Packages workflow uploads the
 * contents of `pkgs/dist`, so a placeholder `com.example.*` package built into
 * it here would ship in the artifact.
 */
describe('pkgs/build.mjs init', () => {
  let tmp = ''

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'beanweb-pkg-'))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  const init = (...args: string[]) =>
    execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), 'init', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      // Piped rather than inherited: three of these expect a failure, and the
      // script's complaint on stderr would otherwise print in a passing run.
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  const pack = (dir: string) =>
    execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), dir, '--dist', join(tmp, 'dist')], {
      cwd: ROOT,
      encoding: 'utf8',
    })

  it('scaffolds a package that builds and installs unchanged', () => {
    const made = JSON.parse(
      init(
        'bean-paint',
        '--name',
        'Bean Paint',
        '--ext',
        '.bpaint',
        '--description',
        'A longer pitch.\nWith a second line.',
        '--into',
        tmp,
        '--json',
      ),
    )
    expect(made.id).toBe('com.example.beanpaint')
    expect(made.files).toEqual(['icon.svg', 'main.js', 'manifest.json'])

    pack(made.dir)
    const contents = readPackage(
      new Uint8Array(readFileSync(join(tmp, 'dist', `${made.id}.pkg`))),
    )
    expect(errorsIn(validatePackage(contents))).toEqual([])
    expect(contents.manifest.name).toBe('Bean Paint')
    expect(contents.manifest.extensions).toEqual(['.bpaint'])
    expect(contents.manifest.permissions).toEqual(['documents'])
    expect(contents.manifest.documents).toEqual(['.bpaint'])
    expect(contents.manifest.description).toBe('A longer pitch.\nWith a second line.')
  })

  it('leaves description out of the manifest when none is given', () => {
    const made = JSON.parse(init('bean-paint', '--into', tmp, '--json'))
    pack(made.dir)
    const contents = readPackage(
      new Uint8Array(readFileSync(join(tmp, 'dist', `${made.id}.pkg`))),
    )
    expect(contents.manifest.description).toBeUndefined()
  })

  it('names the app after the directory when nothing is given', () => {
    const made = JSON.parse(init('bean-paint', '--into', tmp, '--json'))
    expect(made.name).toBe('Bean Paint')
  })

  it('gives it an icon that survives the sanitiser', () => {
    // A package's icon is markup from a stranger rendered into this page, so
    // `packageIcon` sanitises it and falls back to the generic AppIcon when
    // nothing survives. Our own scaffold coming back generic would mean it had
    // shipped a blank icon to everyone who used it.
    const made = JSON.parse(init('bean-paint', '--into', tmp, '--json'))
    const svg = readFileSync(join(made.dir, 'icon.svg'), 'utf8')
    expect(packageIcon(svg)).not.toBe(AppIcon)
  })

  it('refuses to overwrite a package that is already there', () => {
    init('bean-paint', '--into', tmp)
    const entry = join(tmp, 'bean-paint', 'main.js')
    const before = readFileSync(entry, 'utf8')
    expect(() => init('bean-paint', '--into', tmp)).toThrow()
    expect(readFileSync(entry, 'utf8')).toBe(before)
  })

  it('refuses a directory name that is not one', () => {
    expect(() => init('Bean Paint', '--into', tmp)).toThrow()
    expect(() => init('../escape', '--into', tmp)).toThrow()
  })
})

describe('every package here', () => {
  const dirs = readdirSync(join(ROOT, 'pkgs'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'dist')
    .map((d) => d.name)

  it.each(dirs)('%s wears the desktop\'s clothes', (dir) => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'pkgs', dir, 'manifest.json'), 'utf8'))
    expect(manifest.format).toBe(2)
    const source = readFileSync(join(ROOT, 'pkgs', dir, 'main.js'), 'utf8')
    expect(source).toContain('bw.setMenus(')
    // The grey every one of them used to restate, and which stayed in the dark.
    expect(source).not.toMatch(/#d8d8d8/i)
  })
})

describe('a package icon', () => {
  it('sizes an icon to its box, whatever size the file says', () => {
    // A 128px icon must not spill out of a 32px desktop glyph or a 16px row.
    const draw = (svg: string) => {
      const Icon = packageIcon(svg)
      const host = document.createElement('div')
      host.innerHTML = renderToStaticMarkup(createElement(Icon, { size: 32 }))
      return host.querySelector('svg')!
    }
    const fixed = draw('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128px"><rect width="128" height="128"/></svg>')
    expect(fixed.getAttribute('width')).toBe('100%')
    expect(fixed.getAttribute('height')).toBe('100%')
    // Scaled down rather than cropped to its top-left corner.
    expect(fixed.getAttribute('viewBox')).toBe('0 0 128 128')

    const own = draw('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="64" height="64"/>')
    expect(own.getAttribute('viewBox')).toBe('0 0 32 32')
    expect(own.getAttribute('width')).toBe('100%')

    // A relative size says nothing about the drawing's coordinates.
    const relative = draw('<svg xmlns="http://www.w3.org/2000/svg" width="50%" height="50%"/>')
    expect(relative.hasAttribute('viewBox')).toBe(false)
  })
})

describe('pkgs/crm', () => {
  const id = 'com.beanweb.crm'
  const DIGEST = `ghcr.io/hali-coding/beanweb-app-crm@sha256:${'1'.repeat(64)}`

  it('builds a Pro app Coffee Shop accepts, tagged Pro only and describing its service', () => {
    // Into a folder of its own: in CI pkgs/dist already holds the crm.pkg built
    // with the pushed digest (packages.yml), and a plain rebuild here would put
    // the placeholder back over it before it is checksummed and published.
    const dist = mkdtempSync(join(tmpdir(), 'pkgs-crm-'))
    let contents
    try {
      execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), 'crm', '--dist', dist], { cwd: ROOT })
      contents = readPackage(new Uint8Array(readFileSync(join(dist, `${id}.pkg`))))
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
    expect(errorsIn(validatePackage(contents))).toEqual([])
    expect(contents.manifest.editions).toEqual(['pro'])
    expect(contents.manifest.permissions).toEqual(['backend'])
    expect(contents.manifest.backend?.database).toBe(true)
  })

  it('takes the pushed image digest from --set, leaving the committed manifest alone', () => {
    const dist = mkdtempSync(join(tmpdir(), 'pkgs-set-'))
    try {
      execFileSync(
        process.execPath,
        [join(ROOT, 'pkgs', 'build.mjs'), 'crm', '--dist', dist, '--set', `${id}:backend.image=${DIGEST}`],
        { cwd: ROOT },
      )
      const contents = readPackage(new Uint8Array(readFileSync(join(dist, `${id}.pkg`))))
      expect(contents.manifest.backend?.image).toBe(DIGEST)
      expect(errorsIn(validatePackage(contents))).toEqual([])
      const committed = JSON.parse(readFileSync(join(ROOT, 'pkgs', 'crm', 'manifest.json'), 'utf8'))
      expect(committed.backend.image).not.toBe(DIGEST)
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })

  it('refuses an override into a field the manifest does not have', () => {
    expect(() =>
      execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), 'crm', '--set', `${id}:backend.imag=x`], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).toThrow()
  })

  it('keeps the schema version it declares in step with the migrations its service carries', () => {
    const declared = JSON.parse(readFileSync(join(ROOT, 'pkgs', 'crm', 'manifest.json'), 'utf8')).backend.schemaVersion
    const version = JSON.parse(readFileSync(join(ROOT, 'proapps', 'crm', 'package.json'), 'utf8')).version
    const pkgVersion = JSON.parse(readFileSync(join(ROOT, 'pkgs', 'crm', 'manifest.json'), 'utf8')).version
    const migrations = readdirSync(join(ROOT, 'proapps', 'crm', 'migrations')).filter((f) => f.endsWith('.sql')).sort()
    expect(declared).toBe(Number(migrations.at(-1)!.slice(0, 3)))
    // One release, two halves: the package and its service share a version.
    expect(pkgVersion).toBe(version)
  })
})
