import { useCallback, useEffect, useState } from 'react'
import { getDrive, rootOf, type Drive, type Opened } from '@/lib/drives'
import { useFs } from '@/store/fs'

/**
 * What a window on a folder needs besides what is in it: on a drive that is
 * fetched as it is looked at, this looks, whenever `path` changes.
 */
export function useFolder(path: string) {
  // The drive may be mounted under a window that is already open on it, or another
  // take its place there, which has to be looked at afresh.
  const drive = useFs((s) => {
    const root = rootOf(path) ?? ''
    return s.drives[root]?.lazy ? getDrive(root) : null
  })
  const lazy = drive !== null
  const [state, setState] = useState<Opened & { path: string; asked: number; drive: Drive | null }>({ path: '', asked: -1, drive: null })
  const [asked, setAsked] = useState(0)

  useEffect(() => {
    if (!drive) return
    let over = false
    const { nodes, openFolder, visit } = useFs.getState()
    const look = async (): Promise<Opened> => {
      // A path from somewhere else, which nobody has looked along yet.
      if (!nodes[path]) await visit(path)
      else return (await openFolder(path)) ?? {}
      return {}
    }
    void look().then((opened) => {
      if (!over) setState({ ...opened, path, asked, drive })
    })
    return () => {
      over = true
    }
  }, [asked, drive, path])

  const current = state.path === path && state.drive === drive
  return {
    /** Nothing is known of it yet. */
    reading: lazy && !current,
    /** Being looked at again. */
    refreshing: lazy && (!current || state.asked !== asked),
    problem: lazy && current ? state.problem : undefined,
    note: lazy && current ? state.note : undefined,
    /** Look again. */
    refresh: useCallback(() => setAsked((n) => n + 1), []),
    lazy,
  }
}
