import { useMemo, useRef } from 'react'
import { useDesktop } from '@/store/desktop'
import { basename, dirname, useFs } from '@/store/fs'
import { driveAt, type Version } from '@/lib/drives'
import { exportNode, uniqueName } from '@/lib/transfer'

/**
 * Saving a document that someone else may have open.
 *
 * The user's own disk takes every write. A drive refuses one that was
 * based on an older version than the one there, so that the second person to
 * save does not undo the first without ever knowing. What to do about it is a
 * question for the person, and it must read the same in every editor, which is
 * why it is asked here.
 *
 * **The version that counts is the one the window was opened on**, never the
 * one in the store: the drive is refreshed every few seconds underneath an
 * open window, so by the time of the save the store already holds the other
 * person's version and naming that one would overwrite it.
 */

/**
 * Fetch a file's text so that it can be opened, if that is still to be done:
 * null when it is here already. False when it cannot be, with the reason shown.
 * Anything that opens a file calls this first, as an app reads it at once.
 */
export function fetchDocument(app: string, path: string): Promise<boolean> | null {
  const loading = useFs.getState().load(path)
  return loading && finishFetch(app, path, loading)
}

async function finishFetch(app: string, path: string, loading: NonNullable<ReturnType<ReturnType<typeof useFs.getState>['load']>>): Promise<boolean> {
  const answer = await loading
  if (answer.ok) return true
  const { showAlert } = useDesktop.getState()
  const text = `"${basename(path)}" cannot be opened.\n\n${answer.message}`
  if (!answer.download) await showAlert('stop', app, text)
  else if ((await showAlert('warn', app, text, ['Cancel', 'Download'], 1)) === 1) exportNode(path)
  return false
}

export interface Saved {
  path: string
  version: Version
}

/** The version of what is on the disk now; 0 for a new file, or the user's own. */
export const versionOf = (path: string): Version => useFs.getState().nodes[path]?.version ?? 0

/**
 * Write `content` to `path`, asking when it cannot simply be done. Resolves to
 * where it was saved -- another path, if the user chose to keep both -- or null
 * if it was not saved at all, and then the document is still unsaved.
 *
 * `copies: false` is for a caller that cannot follow its document to another
 * path, and so is not offered one. `fromDrive` is whether the document came from
 * one, which its version says until the file has been deleted there.
 */
export async function saveDocument(
  app: string,
  path: string,
  content: string,
  version: Version,
  { copies = true, fromDrive = version !== 0 } = {},
): Promise<Saved | null> {
  const fs = useFs.getState()
  const { showAlert, showSavePanel } = useDesktop.getState()
  const name = basename(path)
  const where = driveAt(path)?.drive.name ?? 'the disk'

  const saveCopy = async (directory: string): Promise<Saved | null> => {
    const target = await showSavePanel('Save a copy', directory, uniqueName(directory, name))
    return target ? saveDocument(app, target, content, versionOf(target)) : null
  }

  // Only what came from a drive has a version. Written now, it would land on the user's own disk instead.
  const unmounted = fromDrive && !fs.onDrive(path)
  if (unmounted || !fs.writable(path)) {
    const text = unmounted ? `"${name}" was on a drive that is no longer here.` : `"${name}" is on ${where}, which you cannot change.`
    if (!copies) {
      await showAlert('stop', app, text)
      return null
    }
    const answer = await showAlert('warn', app, text, ['Cancel', 'Save a Copy'], 1)
    return answer === 1 ? saveCopy('/boot/home/documents') : null
  }

  const result = await fs.put(path, content, version)
  if (result.ok) return { path, version: result.version }
  if (!result.conflict) {
    await showAlert('stop', app, `"${name}" was not saved.\n\n${result.message}`)
    return null
  }

  const there = result.conflict
  const folder = there.kind === 'dir'
  const [text, over] = folder
    ? [`"${name}" is now a folder${there.by ? `, made by ${there.by}` : ''}, so this cannot be saved under that name here.`, null]
    : there.version
      ? [`${there.by ?? 'Someone else'} changed "${name}" after you opened it.\n\nReplacing it discards those changes.`, 'Replace']
      : [`"${name}" is no longer on ${where}. Someone has deleted or renamed it.`, 'Save It Again']
  const buttons = ['Cancel', ...(over ? [over] : []), ...(copies ? ['Save a Copy'] : [])]
  const chosen = buttons[await showAlert('warn', app, text, buttons, buttons.length - 1)]
  if (over && chosen === over) return saveDocument(app, path, content, there.version, { copies, fromDrive: true })
  if (chosen === 'Save a Copy') return saveCopy(useFs.getState().nodes[dirname(path)]?.kind === 'dir' ? dirname(path) : '/boot/home/documents')
  return null
}

/**
 * The version a window's document is based on, kept for it. One per window.
 *
 * Saves go one after another: pressing Alt+S twice quickly would otherwise
 * send the second one with the version from before the first, and the user
 * would be told that they had changed the file themselves.
 */
export function useDocument(app: string) {
  const version = useRef<Version>(0)
  const saving = useRef<Promise<unknown> | null>(null)
  return useMemo(() => {
    const save = async (path: string, content: string, base?: Version): Promise<string | null> => {
      while (saving.current) await saving.current
      const run = saveDocument(app, path, content, base ?? version.current)
      saving.current = run.catch(() => undefined)
      try {
        const saved = await run
        if (saved) version.current = saved.version
        return saved?.path ?? null
      } finally {
        saving.current = null
      }
    }
    return {
      /** The window now shows what is at `path`, as it is on the disk. */
      opened: (path: string) => {
        version.current = versionOf(path)
      },
      /** Save what was opened from `path`. Resolves to where it went, or null. */
      save: (path: string, content: string) => save(path, content),
      /** Save over whatever is at `path`, which the save panel has asked about. */
      saveTo: (path: string, content: string) => save(path, content, versionOf(path)),
      /** Whether the disk holds another version than the one this window opened. */
      behind: (path: string) => {
        const { nodes, onDrive } = useFs.getState()
        return !saving.current && onDrive(path) && Boolean(nodes[path]) && nodes[path].version !== version.current
      },
    }
  }, [app])
}
