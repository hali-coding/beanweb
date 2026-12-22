import { registerPackageApp, unregisterPackageApp } from '@/apps/packageApp'
import { getApp } from '@/apps/registry'
import { useDesktop } from '@/store/desktop'
import { getPolicy } from '@/lib/policy'
import { isPro } from '@/lib/edition'
import { typeList } from '@/lib/fileTypes'
import { joinPath, useFs } from '@/store/fs'
import { deletePayload, usePackages, writePayload } from '@/store/packages'
import { decodeText, readPackage } from './archive'
import { packageRoot } from './bridge'
import { errorsIn, isProOnly, validatePackage, type Problem } from './manifest'
import {
  MAX_ICON_BYTES,
  PERMISSION_LABELS,
  PackageError,
  type InstalledPackage,
  type PackageContents,
  type PackageManifest,
  type Permission,
} from './types'

/**
 * Installing and removing a package.
 *
 * One exported function per action, holding its own confirmation wording, for
 * exactly the reason `lib/disk.ts` gives: more than one place calls these --
 * Coffee Shop's *Browse* tab, its *Installed* tab, and its upload item all do
 * -- and what a destructive action says must not be able to drift between
 * them. Reads the stores through `getState()` because these are actions, not
 * subscriptions.
 */

/** Where an installed package's stub appears, so it is in Tracker and `ls`. */
export const APPS_DIR = '/boot/apps'

const known = (p: Permission): boolean => p in PERMISSION_LABELS

/** The permission lines shown in the install confirmation, in the manifest's order. */
export function permissionLines(manifest: Pick<PackageManifest, 'permissions' | 'documents'>): string[] {
  return manifest.permissions.filter(known).map((p) =>
    p === 'documents' && manifest.documents?.length
      ? `• Open and save ${typeList(manifest.documents, 'and')} files that you choose`
      : `• ${PERMISSION_LABELS[p]}`,
  )
}

function problemText(problems: Problem[]): string {
  return problems.map((p) => `• ${p.message}`).join('\n')
}

/**
 * The name a package's stub takes in `/boot/apps`.
 *
 * The manifest's display name, with the characters a path cannot hold removed.
 * Falls back to the id, which the manifest rules already restrict to something
 * safe.
 */
export function stubPath(name: string, id: string): string {
  const clean = name.replace(/[\/\\]/g, '').trim()
  return joinPath(APPS_DIR, clean || id)
}

const INSTALL_OFF = 'Installing and removing applications is turned off for your account.'

/** Coffee Shop disables the button with the same words; one copy, so they cannot drift. */
export const NEEDS_PRO = 'This app needs BeanWeb Pro.'

export interface InstallResult {
  installed?: InstalledPackage
  /** Why nothing was installed. Absent when the user simply cancelled. */
  error?: string
}

/**
 * Install a package from its archive bytes.
 *
 * Takes bytes rather than a `File` so that the day a store exists it calls this
 * unchanged -- the only thing a source is responsible for is producing them.
 */
export async function installPackage(
  bytes: Uint8Array,
  sourceId: string,
): Promise<InstallResult> {
  const desktop = useDesktop.getState()
  const gen = generation

  // A Pro policy can turn installing off. The server refuses the payload as
  // well; this is only so the answer comes before the confirmation, not after.
  if (!getPolicy().allowInstall) {
    const message = INSTALL_OFF
    await desktop.showAlert('stop', 'Coffee Shop', message)
    return { error: message }
  }

  let contents: PackageContents
  try {
    contents = readPackage(bytes)
  } catch (err) {
    const message = err instanceof PackageError ? err.message : String(err)
    await desktop.showAlert('stop', 'Coffee Shop', message)
    return { error: message }
  }

  const { manifest, files } = contents
  const problems = validatePackage(contents)
  const errors = errorsIn(problems)
  if (errors.length) {
    const message = `"${manifest.name || 'This package'}" cannot be installed.\n\n${problemText(errors)}`
    await desktop.showAlert('stop', 'Coffee Shop', message)
    return { error: message }
  }

  /*
   * A Pro-only package runs against a service only a Pro server has. Refused
   * here rather than only in Coffee Shop, so an upload takes the same answer
   * as the catalogue.
   */
  if (!isPro && isProOnly(manifest)) {
    const message = `"${manifest.name}" cannot be installed. ${NEEDS_PRO}`
    await desktop.showAlert('stop', 'Coffee Shop', message)
    return { error: message }
  }

  /*
   * A package must not be able to take over a built-in app by claiming its id.
   * Checked against the registry rather than the index, because the built-ins
   * are not in the index and are exactly what needs protecting.
   */
  const existing = usePackages.getState().get(manifest.id)
  if (!existing && getApp(manifest.id)) {
    const message = `"${manifest.id}" is already the id of an application here.`
    await desktop.showAlert('stop', 'Coffee Shop', message)
    return { error: message }
  }

  const warnings = problems.filter((p) => p.severity === 'warning')
  const lines = [
    `Install ${manifest.name} ${manifest.version}?`,
    manifest.publisher ? `From ${manifest.publisher}.` : '',
    '',
    manifest.permissions.filter(known).length
      ? `It will be able to:\n${permissionLines(manifest).join('\n')}`
      : 'It has asked for no special access.',
    warnings.length ? `\nNote:\n${problemText(warnings)}` : '',
    existing ? `\nThis replaces the installed version ${existing.manifest.version}.` : '',
  ]
  const answer = await desktop.showAlert(
    'warn',
    'Coffee Shop',
    lines.filter(Boolean).join('\n'),
    ['Cancel', existing ? 'Replace' : 'Install'],
    1,
  )
  if (answer !== 1 || gen !== generation) return {}

  const iconBytes = manifest.icon ? files[manifest.icon] : undefined
  const iconSvg =
    iconBytes && iconBytes.byteLength <= MAX_ICON_BYTES ? decodeText(iconBytes) : undefined

  const pkg: InstalledPackage = {
    manifest,
    installedAt: Date.now(),
    sourceId,
    sizeBytes: bytes.byteLength,
    ...(iconSvg ? { iconSvg } : {}),
  }

  /*
   * The payload first. If it cannot be stored there is nothing to run, and
   * recording it as installed anyway would leave a menu entry that opens an
   * empty window for the rest of the profile's life.
   *
   * Tracked in `committing` so a factory reset can wait for it: until it
   * settles this package is in no list the wipe can see.
   */
  const commit = (async (): Promise<InstallResult | null> => {
    const stored = await writePayload(manifest.id, files)
    if (gen !== generation) {
      if (stored) await deletePayload(manifest.id)
      return {}
    }
    if (!stored) return null

    // Synchronous from here on, so nothing can be cancelled halfway through.
    if (existing) unregisterPackageApp(manifest.id)
    usePackages.getState().put(pkg)
    registerPackageApp(pkg)

    const fs = useFs.getState()
    const stub = stubPath(manifest.name, manifest.id)
    if (!fs.exists(stub)) fs.mkapp(stub, manifest.id)

    return { installed: pkg }
  })()
  committing.add(commit)
  const result = await commit.finally(() => committing.delete(commit))
  if (result) return result

  const message = 'This browser cannot store package files, so nothing was installed.'
  await desktop.showAlert('stop', 'Coffee Shop', message)
  return { error: message }
}

/**
 * Bumped by `cancelInstalls`. An install records the value it started under
 * and commits nothing once it has moved.
 */
let generation = 0

/** Installs past their confirmation, between writing the payload and recording it. */
const committing = new Set<Promise<unknown>>()

/**
 * Abandon every install in flight, for the factory reset.
 *
 * An install the user has already approved is invisible to the wipe while its
 * payload is being written -- it is in neither the index nor the registry yet
 * -- and closing Coffee Shop does not stop it. Left alone it would finish
 * after the wipe and register itself, stub and all, on the freshly reset
 * desktop. So: bump the generation, which makes every install that has not
 * yet committed back out (deleting a payload it wrote, since a reset is taking
 * everything anyway), and wait for the ones mid-write to do so. Once this
 * resolves, `usePackages` lists every package there will be.
 *
 * An install still waiting on its confirmation is not waited for -- the
 * reboot drops that alert, so it may never answer -- but it checks the
 * generation when it does, and commits nothing.
 */
export async function cancelInstalls(): Promise<void> {
  generation++
  await Promise.allSettled([...committing])
}

/**
 * Remove a package.
 *
 * Its windows are closed with `requestClose`, not `closeWindow`, so a package
 * holding unsaved work gets the same prompt its close box would give it -- and
 * refusing abandons the uninstall, the way the shutdown sequence does. Its
 * documents under `/boot/home/packages` are left alone, and the confirmation
 * says so: the user's files are not the app's to delete.
 */
export async function uninstallPackage(id: string): Promise<boolean> {
  const desktop = useDesktop.getState()
  const pkg = usePackages.getState().get(id)
  if (!pkg) return false
  if (!getPolicy().allowInstall) {
    await desktop.showAlert('stop', 'Coffee Shop', INSTALL_OFF)
    return false
  }

  const answer = await desktop.showAlert(
    'stop',
    'Coffee Shop',
    `Remove ${pkg.manifest.name} ${pkg.manifest.version}?\n\n` +
      `Its documents in ${packageRoot(id)} are kept.`,
    ['Cancel', 'Remove'],
    0,
  )
  if (answer !== 1) return false

  // Front-most first, as the shutdown sequence does. `requestClose` resolves
  // void, so a refusal shows up as the window still being there afterwards --
  // the same test `quitNext` makes, and for the same reason.
  const order = [...useDesktop.getState().order].reverse()
  for (const winId of order) {
    if (useDesktop.getState().windows[winId]?.appId !== id) continue
    await desktop.requestClose(winId)
    if (useDesktop.getState().windows[winId]) return false
  }

  await removePackage(id)
  return true
}

/**
 * The removal itself, with no prompt and no windows closed -- the caller has
 * already done both. `uninstallPackage` asks about one package; the factory
 * reset asks once about all of them and quits every window first.
 */
export async function removePackage(id: string): Promise<void> {
  const pkg = usePackages.getState().get(id)
  if (!pkg) return

  unregisterPackageApp(id)
  usePackages.getState().drop(id)
  await deletePayload(id)

  const fs = useFs.getState()
  const stub = stubPath(pkg.manifest.name, id)
  if (fs.nodes[stub]?.appId === id) fs.remove(stub)
}

/**
 * Put every installed package back into the registry.
 *
 * Called from `main.tsx` before the first render, reading the synchronous
 * index: a window restored for a package must be able to resolve its app on the
 * very first pass, or it paints as empty chrome.
 */
export function registerInstalledPackages() {
  for (const pkg of usePackages.getState().installed) registerPackageApp(pkg)
}
