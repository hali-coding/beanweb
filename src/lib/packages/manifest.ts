/**
 * Reading and checking a package's `manifest.json`.
 *
 * The split here is the same one `lib/draw/svg.ts` draws between throwing and
 * reporting: `parseManifest` throws only when there is nothing to look at, and
 * everything a human could reasonably be asked about comes back from
 * `validatePackage` as a list. That is `validateLevel`'s shape too, and for the
 * same reason -- Coffee Shop shows the list before installing, and one day a
 * packaging tool will show the same list before publishing. One implementation,
 * so a package that passes locally is a package that passes on the way in.
 */

import {
  EDITIONS,
  FORMAT,
  PERMISSIONS,
  PackageError,
  type PackageBackend,
  type PackageContents,
  type PackageEdition,
  type PackageManifest,
  type PackageWindow,
  type Permission,
} from './types'

export interface Problem {
  severity: 'error' | 'warning'
  message: string
  /** Which manifest field it is about, when it is about one. */
  field?: string
}

/** Reverse-DNS: lower-case alphanumeric segments, at least two of them. */
const ID_RE = /^[a-z0-9]+(?:[-.][a-z0-9]+)+$/
const VERSION_RE = /^\d+(?:\.\d+)*(?:-[0-9a-z.]+)?$/i
const MAX_ID = 64
const MAX_NAME = 48
/**
 * A container image pinned by digest. A tag (`:latest`, `:1.2`) can be
 * re-pointed after an admin agreed to deploy what it named, so only a digest
 * says exactly what will run. The repository part is kept to the characters
 * a registry reference may hold.
 */
export const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/
const HEALTH_RE = /^\/[A-Za-z0-9._~\-/]*$/

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback

/**
 * Coerce parsed JSON into a manifest, filling defaults.
 *
 * Deliberately lenient: a missing or nonsense field becomes its default and is
 * then reported by `validateManifest`, rather than throwing here and giving the
 * user one problem at a time. Only "this is not an object at all" throws.
 */
export function parseManifest(text: string): PackageManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new PackageError(`manifest.json is not valid JSON: ${(err as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PackageError('manifest.json is not a JSON object.')
  }
  const m = raw as Record<string, unknown>
  const win = (m.window && typeof m.window === 'object' ? m.window : {}) as Record<string, unknown>

  const window: PackageWindow = { defaultW: num(win.defaultW, 420), defaultH: num(win.defaultH, 320) }
  if (typeof win.minW === 'number') window.minW = win.minW
  if (typeof win.minH === 'number') window.minH = win.minH

  const out: PackageManifest = {
    format: num(m.format, 0),
    id: str(m.id).trim(),
    name: str(m.name).trim(),
    version: str(m.version).trim(),
    // Unknown kinds survive parsing so validate can name the one it found.
    kind: str(m.kind).trim() as PackageManifest['kind'],
    entry: str(m.entry).trim(),
    window,
    permissions: Array.isArray(m.permissions)
      ? (m.permissions.filter((p): p is string => typeof p === 'string') as Permission[])
      : [],
  }

  /*
   * Optional fields are assigned only when present, never set to `undefined`.
   * `JSON.stringify` drops an undefined-valued key, so a manifest carrying one
   * would come back from `writePackage` without it and the round trip would
   * not be an equality -- the same canonical-model rule `parseSVG` follows.
   */
  const publisher = str(m.publisher).trim()
  if (publisher) out.publisher = publisher
  const summary = str(m.summary).trim()
  if (summary) out.summary = summary
  const description = str(m.description).trim()
  if (description) out.description = description
  const icon = str(m.icon).trim()
  if (icon) out.icon = icon
  if (m.singleton === true) out.singleton = true
  if (Array.isArray(m.extensions)) {
    out.extensions = m.extensions
      .filter((e): e is string => typeof e === 'string')
      .map((e) => e.toLowerCase())
  }
  if (Array.isArray(m.documents)) {
    out.documents = m.documents
      .filter((e): e is string => typeof e === 'string')
      .map((e) => e.toLowerCase())
  }
  if (Array.isArray(m.editions)) {
    // Unknown editions survive parsing so validate can name them.
    out.editions = m.editions.filter((e): e is string => typeof e === 'string') as PackageEdition[]
  }
  if (m.backend && typeof m.backend === 'object' && !Array.isArray(m.backend)) {
    const b = m.backend as Record<string, unknown>
    const backend: PackageBackend = {
      image: str(b.image).trim(),
      port: num(b.port, 0),
      database: b.database === true,
    }
    const health = str(b.health).trim()
    if (health) backend.health = health
    if (typeof b.schemaVersion === 'number') backend.schemaVersion = b.schemaVersion
    out.backend = backend
  }
  return out
}

/**
 * Whether a package runs only on BeanWeb Pro: it names its editions and the
 * desktop is not one of them. Coffee Shop tags it, and the desktop edition
 * will not install it.
 */
export function isProOnly(m: Pick<PackageManifest, 'editions'>): boolean {
  return Array.isArray(m.editions) && !m.editions.includes('desktop')
}

/**
 * Compare two dotted versions numerically: negative if `a` is older, positive
 * if newer, zero if the same. `1.10` is newer than `1.9`, which a string
 * comparison gets wrong. A pre-release suffix (`1.2.0-beta`) sorts before the
 * release it precedes, and anything unparseable compares as equal rather than
 * claiming an update that may not exist.
 */
export function compareVersions(a: string, b: string): number {
  if (!VERSION_RE.test(a) || !VERSION_RE.test(b)) return 0
  const split = (v: string): [string, string | undefined] => {
    const dash = v.indexOf('-')
    return dash < 0 ? [v, undefined] : [v.slice(0, dash), v.slice(dash + 1)]
  }
  const [aMain, aPre] = split(a)
  const [bMain, bPre] = split(b)
  const as = aMain.split('.').map(Number)
  const bs = bMain.split('.').map(Number)
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const d = (as[i] ?? 0) - (bs[i] ?? 0)
    if (d) return Math.sign(d)
  }
  if (aPre === bPre) return 0
  if (aPre === undefined) return 1
  if (bPre === undefined) return -1
  return comparePrerelease(aPre, bPre)
}

/**
 * Semver's pre-release order: dot-separated identifiers compared left to
 * right, numerically when both are digits (`rc.2` before `rc.10`, which a
 * string comparison reverses), a numeric identifier before an alphanumeric
 * one, and a shorter list before a longer one it is a prefix of.
 */
function comparePrerelease(a: string, b: string): number {
  const as = a.split('.')
  const bs = b.split('.')
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    const x = as[i]
    const y = bs[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const d = Number(x) - Number(y)
      if (d) return Math.sign(d)
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/**
 * A path is safe inside the archive if it stays inside the archive. Rejects
 * absolute paths, `..` segments and Windows separators, which is the same
 * question the sandbox bridge asks about the virtual disk.
 */
export function isSafeEntryPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\')) return false
  return !path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
}

const MAX_DOCUMENT_TYPES = 8
const DOCUMENT_TYPE_RE = /^\.[a-z0-9][a-z0-9_-]{0,15}$/

export function validateManifest(m: PackageManifest): Problem[] {
  const problems: Problem[] = []
  const err = (message: string, field?: string) =>
    problems.push({ severity: 'error', message, field })
  const warn = (message: string, field?: string) =>
    problems.push({ severity: 'warning', message, field })

  if (m.format > FORMAT) {
    err(`This package needs format ${m.format}; this version of BeanWeb reads ${FORMAT}.`, 'format')
  } else if (m.format < 1) {
    err('The manifest has no "format".', 'format')
  }

  if (!m.id) err('The package has no id.', 'id')
  else if (m.id.length > MAX_ID) err(`The id is longer than ${MAX_ID} characters.`, 'id')
  else if (!ID_RE.test(m.id)) {
    err('The id must be lower-case reverse-DNS, e.g. "com.example.beanpaint".', 'id')
  }

  if (!m.name) err('The package has no name.', 'name')
  else if (m.name.length > MAX_NAME) err(`The name is longer than ${MAX_NAME} characters.`, 'name')

  if (!m.version) err('The package has no version.', 'version')
  else if (!VERSION_RE.test(m.version)) warn(`"${m.version}" is not a dotted version.`, 'version')

  if (m.kind !== 'sandboxed') {
    err(`"${m.kind || '(none)'}" is not a package kind this BeanWeb runs.`, 'kind')
  }

  if (!m.entry) err('The manifest names no entry script.', 'entry')
  else if (!isSafeEntryPath(m.entry)) err(`"${m.entry}" is not a path inside the package.`, 'entry')

  if (m.icon !== undefined && !isSafeEntryPath(m.icon)) {
    err(`"${m.icon}" is not a path inside the package.`, 'icon')
  }

  const { defaultW, defaultH, minW, minH } = m.window
  if (defaultW < 120 || defaultW > 4000) err('The default width is out of range.', 'window')
  if (defaultH < 80 || defaultH > 4000) err('The default height is out of range.', 'window')
  if (minW !== undefined && minW > defaultW) warn('The minimum width exceeds the default.', 'window')
  if (minH !== undefined && minH > defaultH) {
    warn('The minimum height exceeds the default.', 'window')
  }

  for (const ext of m.extensions ?? []) {
    if (!ext.startsWith('.') || ext.length < 2 || /[\/\\.\s]/.test(ext.slice(1))) {
      err(`"${ext}" is not a file extension.`, 'extensions')
    }
  }

  /*
   * An unknown permission is a warning, not an error: it is simply not granted,
   * so the package runs with less than it asked for rather than not at all.
   * That is the forward-compatible direction -- the failure is safe.
   */
  for (const p of m.permissions) {
    if (!PERMISSIONS.includes(p)) warn(`"${p}" is not a permission this BeanWeb grants.`, 'permissions')
  }

  /*
   * The types are what the user agrees to, so there is no wildcard and no
   * leaving them out: "files that you choose" of every type is not something
   * this can ask for.
   */
  const types = m.documents ?? []
  if (m.permissions.includes('documents')) {
    if (!types.length) err('The "documents" permission needs a "documents" list of file types.', 'documents')
    if (types.length > MAX_DOCUMENT_TYPES) {
      err(`A package can name at most ${MAX_DOCUMENT_TYPES} types of document.`, 'documents')
    }
  } else if (types.length) {
    warn('The package lists document types but does not ask for the "documents" permission.', 'documents')
  }
  for (const type of types) {
    if (!DOCUMENT_TYPE_RE.test(type)) err(`"${type}" is not a file type; write it as ".svg".`, 'documents')
  }

  if (m.editions !== undefined) {
    if (!m.editions.length) err('"editions" names no edition; leave it out to run on every one.', 'editions')
    for (const e of m.editions) {
      if (!EDITIONS.includes(e)) err(`"${e}" is not a BeanWeb edition.`, 'editions')
    }
  }

  if (m.backend) {
    const b = m.backend
    if (!m.editions?.includes('pro')) {
      err('A package with a backend must list "pro" in its editions.', 'backend')
    }
    if (!IMAGE_RE.test(b.image)) {
      err('The backend image must be pinned by digest, e.g. "ghcr.io/acme/crm@sha256:…".', 'backend')
    }
    if (!Number.isInteger(b.port) || b.port < 1 || b.port > 65535) {
      err('The backend port must be a whole number from 1 to 65535.', 'backend')
    }
    if (b.health !== undefined && !HEALTH_RE.test(b.health)) {
      err(`"${b.health}" is not a path for the backend's health check.`, 'backend')
    }
    if (b.schemaVersion !== undefined && (!Number.isInteger(b.schemaVersion) || b.schemaVersion < 0)) {
      err('The backend schemaVersion must be a whole number.', 'backend')
    }
    if (!m.permissions.includes('backend')) {
      warn('The package has a backend but does not ask for the "backend" permission to reach it.', 'permissions')
    }
  } else if (m.permissions.includes('backend')) {
    warn('The package asks for the "backend" permission but describes no backend.', 'permissions')
  }

  return problems
}

/** The manifest's problems, plus the ones only the archive can answer. */
export function validatePackage(contents: PackageContents): Problem[] {
  const { manifest, files } = contents
  const problems = validateManifest(manifest)

  if (manifest.entry && isSafeEntryPath(manifest.entry) && !(manifest.entry in files)) {
    problems.push({
      severity: 'error',
      message: `The entry script "${manifest.entry}" is not in the package.`,
      field: 'entry',
    })
  }
  if (manifest.icon && isSafeEntryPath(manifest.icon) && !(manifest.icon in files)) {
    problems.push({
      severity: 'warning',
      message: `The icon "${manifest.icon}" is not in the package; the generic one is used.`,
      field: 'icon',
    })
  }
  const page = files['index.html']
  // A tag at a time, so that no page can make this slow.
  const tags = page ? new TextDecoder().decode(page).split('<') : []
  if (tags.some((tag) => /^[a-z][^>]*?\son[a-z]+\s*=/i.test(tag))) {
    problems.push({
      severity: 'warning',
      message: 'index.html has inline event handlers like onclick="…", which do not run.',
    })
  }
  return problems
}

export const errorsIn = (problems: Problem[]): Problem[] =>
  problems.filter((p) => p.severity === 'error')
