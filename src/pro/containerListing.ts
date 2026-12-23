import { useFs } from '@/store/fs'

/** BeanContainer's id and place in /boot/apps. Apart from the app, as a build without it still tidies up. */
export const APP_ID = 'beancontainer'
const APP_PATH = '/boot/apps/BeanContainer'

/** The user's own disk holds that folder: a reset empties it, and an earlier session may have filled it. */
export function listInApps(allowed: boolean) {
  const fs = useFs.getState()
  const there = fs.nodes[APP_PATH]
  if (allowed && !there) fs.mkapp(APP_PATH, APP_ID)
  else if (!allowed && there?.appId === APP_ID) fs.remove(APP_PATH)
}
