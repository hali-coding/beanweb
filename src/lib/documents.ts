import { useMemo, useRef } from 'react'
import { useDesktop } from '@/store/desktop'
import { basename, dirname, useFs } from '@/store/fs'
import { uniqueName } from '@/lib/transfer'

/**
 * Saving a document that someone else may have open.
 *
 * The user's own disk takes every write. The shared drive refuses one that was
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

export interface Saved {
  path: string
  version: number
}

/** The version of what is on the disk now; 0 for a new file, or the user's own. */
export const versionOf = (path: string): number => useFs.getState().nodes[path]?.version ?? 0

/**
 * Write `content` to `path`, asking when it cannot simply be done. Resolves to
 * where it was saved -- another path, if the user chose to keep both -- or null
 * if it was not saved at all, and then the document is still unsaved.
 *
 * `copies: false` is for a caller that cannot follow its document to another
 * path, and so is not offered one.
 */
export async function saveDocument(
  app: string,
  path: string,
  content: string,
  version: number,
  { copies = true } = {},
): Promise<Saved | null> {
  const fs = useFs.getState()
  const { showAlert, showSavePanel } = useDesktop.getState()
  const name = basename(path)

  const saveCopy = async (directory: string): Promise<Saved | null> => {
    const target = await showSavePanel('Save a copy', directory, uniqueName(directory, name))
    return target ? saveDocument(app, target, content, versionOf(target)) : null
  }

  if (!fs.writable(path)) {
    const text = `"${name}" is on the shared drive, which you cannot change.`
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
      : [`"${name}" is no longer on the shared drive. Someone has deleted or renamed it.`, 'Save It Again']
  const buttons = ['Cancel', ...(over ? [over] : []), ...(copies ? ['Save a Copy'] : [])]
  const chosen = buttons[await showAlert('warn', app, text, buttons, buttons.length - 1)]
  if (over && chosen === over) return saveDocument(app, path, content, there.version, { copies })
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
  const version = useRef(0)
  const saving = useRef<Promise<unknown> | null>(null)
  return useMemo(() => {
    const save = async (path: string, content: string, base?: number): Promise<string | null> => {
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
        const { nodes, isShared } = useFs.getState()
        return !saving.current && isShared(path) && Boolean(nodes[path]) && nodes[path].version !== version.current
      },
    }
  }, [app])
}
