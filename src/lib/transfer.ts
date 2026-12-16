import { useDesktop } from '@/store/desktop'
import { joinPath, useFs } from '@/store/fs'
import { SHARED_ROOT, getSharedDrive, type SharedResult } from '@/lib/sharedDrive'

/**
 * The two doors between the virtual disk and the real computer.
 *
 * Lives here rather than in any caller because Tracker's File menu, a drop onto
 * a Tracker window and Terminal's `import`/`export` all offer the same thing,
 * and the size limit, the refusal wording and the collision rule must not be
 * able to drift between the three. Reads the stores through `getState()` for
 * the same reason `lib/disk.ts` does -- these are actions, not subscriptions,
 * and nothing renders from them.
 *
 * It is also the only seam a test can reach: the host picker and the download
 * anchor do not exist under jsdom, but `importFiles` takes a hand-built `File`.
 */

/**
 * Per file. The whole disk lives in one localStorage key and the quota is
 * around 5 MB; `store/fs.ts` swallows a quota failure silently, so without a
 * limit here a large import would look like it worked and be gone on reload.
 */
export const MAX_IMPORT_BYTES = 512 * 1024

/** NUL, or the replacement character a failed UTF-8 decode leaves behind. */
const looksBinary = (text: string) => /[\u0000\uFFFD]/.test(text)

export interface PickOptions {
  /**
   * An `accept` filter, for a caller that wants one file type and nothing
   * else. Left unset for a text import, and that is deliberate: on Windows a
   * filter list *replaces* "All files" rather than adding to it, which would
   * hide an extension-less text file. What counts as text is decided by
   * reading the bytes. A `.pkg` has an extension by definition, so Coffee
   * Shop's upload source does pass one.
   */
  accept?: string
  multiple?: boolean
}

/** Open the host's file picker. Resolves `[]` if the user cancels. */
export function pickFiles(options: PickOptions = {}): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = options.multiple ?? true
    if (options.accept) input.accept = options.accept
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true })
    // Where the browser fires it, this settles the promise on a cancelled
    // picker instead of leaving it pending for the life of the tab.
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

/** "notes.txt" landing beside an existing "notes.txt" becomes "notes 2.txt". */
export function uniqueName(dir: string, name: string): string {
  const nodes = useFs.getState().nodes
  if (!nodes[joinPath(dir, name)]) return name
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let n = 1
  let candidate = name
  while (nodes[joinPath(dir, candidate)]) candidate = `${stem} ${++n}${ext}`
  return candidate
}

/**
 * Read host files as text and write them into `dir`, resolving the paths
 * written. A file that is too large or is not text is skipped; the skipped
 * ones are reported together in one alert rather than one apiece.
 */
export async function importFiles(files: File[], dir: string): Promise<string[]> {
  const parent = useFs.getState().nodes[dir]
  if (!parent || parent.kind !== 'dir') return []

  if (!useFs.getState().writable(dir)) {
    void useDesktop.getState().showAlert('stop', 'Import', 'You can read the shared drive, but not change it.')
    return []
  }

  const written: string[] = []
  const refused: string[] = []

  for (const file of files) {
    // A directory drop hands over paths, not bare names.
    const name = file.name.split(/[\/]/).pop() ?? ''
    if (!name) continue

    if (file.size > MAX_IMPORT_BYTES) {
      refused.push(`"${name}" is larger than ${MAX_IMPORT_BYTES / 1024} KiB.`)
      continue
    }

    const text = await file.text()
    if (looksBinary(text)) {
      refused.push(`"${name}" is not a text file.`)
      continue
    }

    // Read fresh each time, so two files of the same name in one drop do not
    // collide with each other.
    const target = joinPath(dir, uniqueName(dir, name))
    const saved = await useFs.getState().put(target, text)
    if (saved.ok) written.push(target)
    else refused.push(`"${name}" was not imported. ${saved.conflict ? 'There is already one there.' : saved.message}`)
  }

  if (refused.length) {
    void useDesktop.getState().showAlert('stop', 'Import', refused.join('\n'))
  }
  return written
}

/** Pick and import in one call -- what all three entry points invoke. */
export async function importFromHost(dir: string): Promise<string[]> {
  return importFiles(await pickFiles(), dir)
}

/**
 * Hand a name and some text to the browser as a download.
 *
 * Split out of `exportNode` because Draw exports a drawing it is holding in
 * memory rather than one on the disk, and the anchor-and-object-URL dance
 * below is exactly the sort of thing that must not exist in two places.
 */
export function exportText(name: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  // An anchor outside the document does not reliably start a download.
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoking in the same task races the download; let the click finish first.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** What an extension means to the browser, so a saved `.svg` opens as one. */
export function mimeFor(name: string): string {
  return name.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'text/plain;charset=utf-8'
}

/**
 * Hand a text node to the browser as a download. False if the path is not a
 * text node -- directories and application stubs have no content to write.
 */
export function exportNode(path: string): boolean {
  const node = useFs.getState().nodes[path]
  if (!node || node.kind !== 'text') return false
  exportText(node.name, node.content ?? '', mimeFor(node.name))
  return true
}

/**
 * Copy a file, or a folder and everything in it, into `dir` -- which is how
 * something gets from the user's own disk to the shared drive and back.
 * Resolves the new path, or null with the reason shown. Applications are left
 * out: a stub means nothing on somebody else's desktop.
 */
export async function copyNode(path: string, dir: string): Promise<string | null> {
  const { nodes, list, put, mkdir, isShared } = useFs.getState()
  const node = nodes[path]
  if (!node || node.kind === 'app') return null

  // From a snapshot, so a folder copied into itself does not copy the copy.
  const walk = (from: string): string[] => [from, ...(nodes[from].kind === 'dir' ? list(from).flatMap((n) => walk(n.path)) : [])]
  const all = walk(path).filter((p) => nodes[p].kind !== 'app')
  const target = joinPath(dir, uniqueName(dir, node.name))

  for (const from of all) {
    const to = target + from.slice(path.length)
    let made: SharedResult = { ok: true, version: 0 }
    if (nodes[from].kind !== 'dir') made = await put(to, nodes[from].content ?? '')
    else if (isShared(to)) made = await getSharedDrive()!.mkdir(to.slice(SHARED_ROOT.length))
    else mkdir(to)
    if (made.ok) continue
    const why = made.conflict ? 'There is already one there.' : made.message
    void useDesktop
      .getState()
      .showAlert('stop', 'Copy', `"${node.name}" was not copied${to === target ? '' : ' in full'}. ${why}`)
    return null
  }
  return target
}
