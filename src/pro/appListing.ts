import { useFs } from '@/store/fs'

/**
 * The apps only some people have, and their places in /boot/apps. Apart from
 * the apps themselves, as a build or a user without one still tidies up.
 */
export const BEANCONTAINER = { id: 'beancontainer', path: '/boot/apps/BeanContainer' }
export const ORGANIZATION = { id: 'organization', path: '/boot/apps/Organization' }

/** The user's own disk holds that folder: a reset empties it, and an earlier session may have filled it. */
export function listInApps({ id, path }: { id: string; path: string }, allowed: boolean) {
  const fs = useFs.getState()
  const there = fs.nodes[path]
  if (allowed && !there) fs.mkapp(path, id)
  else if (!allowed && there?.appId === id) fs.remove(path)
}
