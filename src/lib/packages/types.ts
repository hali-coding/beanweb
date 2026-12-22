/**
 * The model behind an installable app package.
 *
 * Pure data with no DOM, like `lib/draw/types.ts` and `lib/basic/screen.ts`,
 * which is what puts the whole format layer inside the jsdom suite.
 *
 * A package is a zip called `.pkg` -- R5's own installer format, so the
 * extension is in keeping -- holding a `manifest.json`, an entry script and
 * whatever else the app needs. Nothing in here knows how a package is stored
 * or run; `store/packages.ts` owns the first and `apps/SandboxHost.tsx` the
 * second.
 */

/** Bumped only for a change that an older BeanWeb could not read. */
export const FORMAT = 2

/**
 * Cap on the archive as it arrives. `lib/transfer.ts` caps a text import at
 * 512 KiB because the disk shares one ~5 MB localStorage key; package payloads
 * go to IndexedDB instead and so escape that budget, but an unbounded package
 * is still a way to fill someone's profile.
 */
export const MAX_PACKAGE_BYTES = 2 * 1024 * 1024

/**
 * Cap on the *unpacked* total, checked against the sizes the zip declares
 * before anything is decompressed. Deflate reaches ratios near 1000:1, so
 * without this a 2 MiB archive that passes the cap above can still ask for a
 * couple of gigabytes and take the tab with it.
 */
export const MAX_UNPACKED_BYTES = 8 * 1024 * 1024

/**
 * How the package's code is run. One kind today; the field exists because the
 * question "what runs this?" is exactly what a second kind would answer, and
 * retrofitting it into a published format is not possible.
 */
export type PackageKind = 'sandboxed'

/**
 * What a package may ask the host to do on its behalf. Declared up front so
 * the install confirmation can name it, which is also the field a future
 * store's review would read.
 */
export type Permission = 'fs' | 'documents' | 'backend'

export const PERMISSIONS: readonly Permission[] = ['fs', 'documents', 'backend']

/** Human wording for the install confirmation, so a user can weigh the ask. */
export const PERMISSION_LABELS: Record<Permission, string> = {
  fs: 'Read and write files in its own folder',
  // Installing names the types: see permissionLines in install.ts.
  documents: 'Open and save files that you choose',
  backend: "Talk to its own service on your organisation's BeanWeb server, signed in as you",
}

/** Which BeanWeb a package runs on. Absent means every edition. */
export type PackageEdition = 'desktop' | 'pro'

export const EDITIONS: readonly PackageEdition[] = ['desktop', 'pro']

/**
 * A Pro app's server half: a container image the organisation's BeanWeb Pro
 * server runs on the app's behalf, and talks to through its gateway
 * (`docs/pro-apps.md`). Only ever *described* here -- nothing in the browser
 * runs it. The image is pinned by digest, because a tag can be re-pointed
 * after an admin has agreed to deploy what it named.
 */
export interface PackageBackend {
  /** `registry/name@sha256:<64 hex>`. */
  image: string
  /** The port the service listens on inside its container. */
  port: number
  /** Whether it gets a schema and a login role of its own in Postgres. */
  database: boolean
  /** Path answered with 200 once the service is ready. Defaults to `/health`. */
  health?: string
  /** The highest migration the image carries, shown to the admin who deploys it. */
  schemaVersion?: number
}

export interface PackageWindow {
  defaultW: number
  defaultH: number
  minW?: number
  minH?: number
}

export interface PackageManifest {
  format: number
  /** Reverse-DNS. The install key, the app id, and the folder name. */
  id: string
  name: string
  version: string
  kind: PackageKind
  /** Path within the archive of the script the sandbox loads. */
  entry: string
  publisher?: string
  /** One line, shown wherever a listing is compact -- a table row's neighbour. */
  summary?: string
  /**
   * The longer pitch, shown only in the detail pane where there is room for
   * it. Free-form and may hold its own line breaks; unlike `summary` it is
   * not meant to fit in one line.
   */
  description?: string
  /** Path within the archive of an SVG icon on the usual 32-unit grid. */
  icon?: string
  window: PackageWindow
  singleton?: boolean
  /** File types this app claims, e.g. ['.bpaint']. Lower case, with the dot. */
  extensions?: string[]
  permissions: Permission[]
  /** The file types the `documents` permission is for, e.g. ['.bicon', '.svg']. */
  documents?: string[]
  /** Which editions it runs on; absent means all of them. `['pro']` is "Pro only". */
  editions?: PackageEdition[]
  /** A Pro app's service. Requires `editions` to name `'pro'`. */
  backend?: PackageBackend
}

/** Every entry in the archive, keyed by its path within it. */
export type PackageFiles = Record<string, Uint8Array>

export interface PackageContents {
  manifest: PackageManifest
  files: PackageFiles
}

/**
 * Cap on the icon kept in the index. An icon is a few hundred bytes of SVG;
 * anything of this size is not an icon and does not belong in a record that is
 * read synchronously on every boot.
 */
export const MAX_ICON_BYTES = 16 * 1024

/** The index record. Deliberately holds no payload -- see `store/packages.ts`. */
export interface InstalledPackage {
  manifest: PackageManifest
  installedAt: number
  /** Which `PackageSource` it came from, for Coffee Shop's *Installed* listing. */
  sourceId: string
  sizeBytes: number
  /**
   * The icon's SVG, sanitised at install.
   *
   * The one piece of the payload that lives in the index, because the Deskbar
   * and Tracker need it during the synchronous boot registration and the
   * payload is not there yet. Everything else waits for a window to open.
   */
  iconSvg?: string
}

/** Structural failures: not a zip, no manifest, manifest is not JSON. */
export class PackageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PackageError'
  }
}
