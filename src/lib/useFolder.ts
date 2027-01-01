import { useCallback, useEffect, useState } from 'react'
import { rootOf, type Opened } from '@/lib/drives'
import { useFs } from '@/store/fs'

/**
 * What a window on a folder needs besides what is in it: on a drive that is
 * fetched as it is looked at, this looks, whenever `path` changes.
 */
export function useFolder(path: string) {
  // The drive may be mounted under a window that is already open on it.
  const lazy = useFs((s) => Boolean(s.drives[rootOf(path) ?? '']?.lazy))
  const [state, setState] = useState<Opened & { path: string; asked: number }>({ path: '', asked: -1 })
  const [asked, setAsked] = useState(0)

  useEffect(() => {
    if (!lazy) return
    let over = false
    const { nodes, openFolder, visit } = useFs.getState()
    const look = async (): Promise<Opened> => {
      // A path from somewhere else, which nobody has looked along yet.
      if (!nodes[path]) await visit(path)
      else return (await openFolder(path)) ?? {}
      return {}
    }
    void look().then((opened) => {
      if (!over) setState({ ...opened, path, asked })
    })
    return () => {
      over = true
    }
  }, [asked, lazy, path])

  const current = state.path === path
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
