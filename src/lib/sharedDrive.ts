import { getDrive, mountDrive, type Drive } from '@/lib/drives'

/**
 * The organisation's shared drive: the one drive there is at most one of, at a
 * place of its own and held whole. `lib/drives.ts` is the rest, and like it this
 * is imported before any store.
 */
export type { DriveNode as SharedNode, DriveConflict as SharedConflict, DriveResult as SharedResult, Drive as SharedDrive } from '@/lib/drives'

export const SHARED_ROOT = '/shared'

export const setSharedDrive = (next: Drive | null) => mountDrive(SHARED_ROOT, next)
export const getSharedDrive = (): Drive | null => getDrive(SHARED_ROOT)
