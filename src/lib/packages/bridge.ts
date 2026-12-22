/**
 * The host half of the sandbox protocol.
 *
 * A package runs in an iframe on an opaque origin and can therefore touch
 * nothing of BeanWeb's directly. Everything it is allowed to do arrives here as
 * a message and leaves as a reply.
 *
 * There is no DOM in this file. Like `lib/basic/host.ts`, the outside world is
 * a small injected interface -- which is what lets the whole protocol be tested
 * under jsdom, where an iframe's scripts never run at all. `apps/SandboxHost`
 * supplies the real implementation and owns the `postMessage` plumbing.
 *
 * Two rules the wire format depends on:
 *
 *  - Every path a guest names is resolved inside its own folder and rejected if
 *    it lands anywhere else. That folder is the guest's entire view of the disk.
 *  - A verb the manifest has no permission for is refused here, not at the call
 *    site, so there is one place to read to know what a package can do.
 */

import { basename, resolvePath } from '@/store/fs'
import { hasType } from '@/lib/fileTypes'
import type { AlertKind } from '@/lib/types'
import type { Permission } from './types'
import { plainLine, readMenuItems, readMenus, type GuestMenu, type GuestMenuItem } from './menus'
import {
  API_METHODS,
  MAX_API_BODY,
  MAX_API_RESPONSE,
  type ApiMethod,
  type ApiRequest,
  type ApiResponse,
} from './transport'

export { MAX_API_BODY, MAX_API_RESPONSE }

/** Where a package's own files live on the virtual disk. */
export const PACKAGES_DIR = '/boot/home/packages'

export const packageRoot = (pkgId: string): string => `${PACKAGES_DIR}/${pkgId}`

/** What the bridge is allowed to do on the guest's behalf. */
export interface BridgeHost {
  setTitle(title: string): void
  close(): void
  alert(kind: AlertKind, text: string, buttons?: string[]): Promise<number>
  readFile(path: string): string | undefined
  /** Rejects when the file was not saved: one on the shared drive may not be. */
  writeFile(path: string, content: string): void | Promise<void>
  listDir(path: string): string[]
  removeFile(path: string): boolean
  /**
   * The desktop's file panel, holding only files `refuse` has nothing against.
   * Rejects when the package is not in a position to ask.
   */
  openPanel(types: readonly string[], refuse: (path: string) => string | null): Promise<string | null>
  savePanel(types: readonly string[], refuse: (path: string) => string | null, name: string): Promise<string | null>
  /** Draw these as the window's menu bar. */
  setMenus(menus: GuestMenu[]): void
  /** Open a menu at a point in the frame. Resolves to the id picked, or null. */
  popupMenu(items: GuestMenuItem[], x: number, y: number): Promise<string | null>
  /** The pointer went down inside the frame, where the desktop cannot see it. */
  pressed(): void
  /** One of the desktop's own keys, pressed inside the frame. */
  key(key: 'w' | 'tab', shift: boolean): void
  /** Whether closing the window would lose work, and whether it can save it. */
  setDirty(dirty: boolean, canSave: boolean): void
  /** The package heard the close prompt's *Save*. */
  saving(token: unknown): void
  saved(token: unknown, ok: boolean): void
  /** It has dropped what it kept of the work the user chose not to save. */
  discarded(): void
  /**
   * Send a request to the package's own service. Absent in the desktop
   * edition, which has no server to send it to -- see `./transport.ts`.
   */
  apiRequest?(pkgId: string, request: ApiRequest): Promise<ApiResponse>
}

export interface BridgeContext {
  pkgId: string
  permissions: readonly Permission[]
  /**
   * The document the window was launched on, when a package claims the file
   * type -- Tracker passes it as the window's `args.path`.
   *
   * It comes from the host, never from the guest: nothing a package can say
   * reaches this field, and no bridge verb opens a window. So it is exactly
   * the file the user double-clicked, and that double-click is the consent --
   * the same shape as picking a file from a panel.
   */
  openPath?: string
  /** The types of file the `documents` permission is for. */
  documents?: readonly string[]
  /**
   * The files the user has picked for this window in a file panel. Added to
   * here and nowhere else, and gone with the window.
   */
  granted?: Set<string>
}

export interface GuestMessage {
  id: number
  verb: string
  [arg: string]: unknown
}

export interface HostReply {
  id: number
  ok: boolean
  value?: unknown
  error?: string
}

/** A message is ours if it has a numeric id and a verb. Anything else is noise. */
export function isGuestMessage(data: unknown): data is GuestMessage {
  if (!data || typeof data !== 'object') return false
  const m = data as Partial<GuestMessage>
  return typeof m.id === 'number' && typeof m.verb === 'string'
}

/**
 * Resolve a guest path inside its own folder, or null if it escapes.
 *
 * `resolvePath` already collapses `.` and `..` and clamps at the root, so the
 * only thing left to check is where it landed. Re-implementing the traversal
 * rules here is how the two would drift apart.
 */
export function resolveInPackage(pkgId: string, path: unknown): string | null {
  if (typeof path !== 'string' || !path) return null
  const root = packageRoot(pkgId)
  const resolved = resolvePath(root, path)
  if (resolved !== root && !resolved.startsWith(`${root}/`)) return null
  return resolved
}

/**
 * A guest path, resolved to somewhere the package is allowed to touch.
 *
 * That is its own folder, plus the one document it was opened on and any the
 * user has picked for it in a file panel. A document has to be named exactly -- there is no relative route to it -- so a package
 * cannot go looking for its neighbours in the folder it happens to sit in.
 */
export function resolveForPackage(ctx: BridgeContext, path: unknown): string | null {
  const inside = resolveInPackage(ctx.pkgId, path)
  if (inside) return inside
  if (ctx.openPath && path === ctx.openPath) return ctx.openPath
  if (typeof path === 'string' && ctx.granted?.has(path)) return path
  return null
}

/**
 * Why a file may not be handed to a package, or null if it may.
 *
 * Asked by the panel, so that the user is told, and again of whatever the
 * panel came back with, so that it holds whatever the panel does. The types
 * only ever narrow the choice: nothing here grants a file nobody picked.
 */
export function refuseDocument(
  ctx: BridgeContext,
  path: string,
  types: readonly string[] = ctx.documents ?? [],
): string | null {
  if (resolvePath('/', path) !== path || !hasType(basename(path), types)) {
    return `"${basename(path)}" is not a type of file this application can open.`
  }
  if (path.startsWith(`${PACKAGES_DIR}/`) && !resolveInPackage(ctx.pkgId, path)) {
    return `"${basename(path)}" is in another application's folder.`
  }
  return null
}

const FS_VERBS = new Set(['fs.read', 'fs.write', 'fs.list', 'fs.remove'])

const MAX_API_PATH = 1024

/**
 * A guest's service path, normalised, or null if it is not one.
 *
 * Relative to the service's own root, so it may not name a scheme, a host or
 * a backslash, and no `..` segment may survive -- not even an encoded one,
 * which `URL` would leave alone and a server behind the gateway might decode.
 * The query string is kept; the fragment is not sent anywhere, so it is
 * dropped.
 */
export function normaliseApiPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_API_PATH) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//') || raw.includes('\\')) return null
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return null
  const [pathPart, ...rest] = raw.split('#')[0]!.split('?')
  const segments = pathPart!.split('/')
  for (const seg of segments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(seg)
    } catch {
      return null
    }
    if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) return null
  }
  const path = `/${segments.filter(Boolean).join('/')}`
  const query = rest.length ? `?${rest.join('?')}` : ''
  return path + (query === '?' ? '' : query)
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * Build the handler for one package's frame.
 *
 * Returns a function taking a guest message and resolving the reply to post
 * back. It never throws: a guest that sends nonsense gets `ok: false` and a
 * reason, because the alternative is an unhandled rejection in a message
 * listener and a frame that hangs waiting for an answer.
 */
export function createBridge(ctx: BridgeContext, host: BridgeHost) {
  const denied = (id: number, error: string): HostReply => ({ id, ok: false, error })

  let choosing = false

  /** One file panel, and the grant that comes of it. */
  async function choose(
    wanted: unknown,
    ask: (types: string[], refuse: (path: string) => string | null) => Promise<string | null>,
  ) {
    if (choosing) throw new Error('A file panel is already open.')
    // Some of the types it was installed with, never one it was not.
    const types = (ctx.documents ?? []).filter((t) => !Array.isArray(wanted) || wanted.includes(t))
    if (!types.length) throw new Error('This package was not installed to open files of that type.')
    choosing = true
    try {
      const refuse = (path: string) => refuseDocument(ctx, path, types)
      const path = await ask(types, refuse)
      if (path === null) return null
      const refused = refuse(path)
      if (refused) throw new Error(refused)
      ctx.granted?.add(path)
      return { path, name: basename(path) }
    } finally {
      choosing = false
    }
  }

  return async function handle(message: GuestMessage): Promise<HostReply> {
    const { id, verb } = message

    // A file the user picked, or opened the window on, can be read and
    // written without `fs`, which is about the package's own folder.
    const picked =
      (verb === 'fs.read' || verb === 'fs.write') &&
      typeof message.path === 'string' &&
      ctx.permissions.includes('documents') &&
      (ctx.granted?.has(message.path) || message.path === ctx.openPath)
    if (verb.startsWith('documents.') && !ctx.permissions.includes('documents')) {
      return denied(id, 'This package did not ask to open documents.')
    }
    if (FS_VERBS.has(verb) && !picked && !ctx.permissions.includes('fs')) {
      return denied(id, 'This package did not ask for filesystem access.')
    }
    if (verb === 'api.request' && !ctx.permissions.includes('backend')) {
      return denied(id, 'This package did not ask to reach a service.')
    }

    try {
      switch (verb) {
        case 'ready':
          return {
            id,
            ok: true,
            value: {
              pkgId: ctx.pkgId,
              root: packageRoot(ctx.pkgId),
              path: ctx.openPath ?? null,
            },
          }

        case 'setTitle': {
          const title = str(message.title)
          if (title === null) return denied(id, 'setTitle needs a string.')
          // Trimmed and capped: the tab is chrome, and a guest must not be able
          // to push the Deskbar around with a title a thousand characters long.
          host.setTitle(title.trim().slice(0, 64))
          return { id, ok: true }
        }

        case 'close':
          host.close()
          return { id, ok: true }

        case 'window.press':
          host.pressed()
          return { id, ok: true }

        case 'window.key':
          if (message.key !== 'w' && message.key !== 'tab') return denied(id, 'That is not one of the desktop\'s keys.')
          host.key(message.key, message.shift === true)
          return { id, ok: true }

        case 'window.dirty':
          host.setDirty(message.dirty === true, message.canSave === true)
          return { id, ok: true }

        case 'window.saving':
          host.saving(message.token)
          return { id, ok: true }

        case 'window.saved':
          host.saved(message.token, message.ok === true)
          return { id, ok: true }

        case 'window.discarded':
          host.discarded()
          return { id, ok: true }

        case 'menu.set':
          if (!Array.isArray(message.menus)) return denied(id, 'setMenus needs a list of menus.')
          host.setMenus(readMenus(message.menus))
          return { id, ok: true }

        case 'menu.popup': {
          const items = readMenuItems(message.items)
          if (!items.some((item) => !item.separator)) return { id, ok: true, value: null }
          return { id, ok: true, value: await host.popupMenu(items, num(message.x), num(message.y)) }
        }

        case 'alert': {
          const text = str(message.text)
          if (text === null) return denied(id, 'alert needs a string.')
          const kind = (['info', 'warn', 'stop'] as const).includes(message.kind as AlertKind)
            ? (message.kind as AlertKind)
            : 'info'
          const buttons = Array.isArray(message.buttons)
            ? message.buttons.filter((b): b is string => typeof b === 'string').slice(0, 3)
            : undefined
          return { id, ok: true, value: await host.alert(kind, text.slice(0, 2000), buttons) }
        }

        case 'documents.open':
          return {
            id,
            ok: true,
            value: await choose(message.types, (types, refuse) => host.openPanel(types, refuse)),
          }

        case 'documents.save': {
          // A suggestion for the field, so a name and never a path.
          const name = (plainLine(message.name, 100) ?? '').replace(/[\/\\]/g, '')
          return {
            id,
            ok: true,
            value: await choose(message.types, (types, refuse) => host.savePanel(types, refuse, name)),
          }
        }

        case 'fs.read': {
          const path = resolveForPackage(ctx, message.path)
          if (!path) return denied(id, 'That path is outside the package folder.')
          return { id, ok: true, value: host.readFile(path) ?? null }
        }

        case 'fs.write': {
          const path = resolveForPackage(ctx, message.path)
          if (!path) return denied(id, 'That path is outside the package folder.')
          const content = str(message.content)
          if (content === null) return denied(id, 'fs.write needs a string.')
          await host.writeFile(path, content)
          return { id, ok: true }
        }

        case 'fs.list': {
          // Its own folder only: one document says nothing of the ones beside it.
          const path = resolveInPackage(ctx.pkgId, message.path ?? '.')
          if (!path) return denied(id, 'That path is outside the package folder.')
          return { id, ok: true, value: host.listDir(path) }
        }

        case 'fs.remove': {
          // Neither the document it was opened on nor one the user picked is
          // the guest's to delete: opening a file in an editor grants editing
          // it, which is not the same as throwing it away.
          if (message.path && message.path === ctx.openPath) return denied(id, 'Cannot remove the opened document.')
          const path = resolveInPackage(ctx.pkgId, message.path)
          if (!path) return denied(id, 'That path is outside the package folder.')
          if (path === packageRoot(ctx.pkgId)) return denied(id, 'Cannot remove the package folder.')
          return { id, ok: true, value: host.removeFile(path) }
        }

        case 'api.request': {
          if (!host.apiRequest) return denied(id, 'This app needs BeanWeb Pro to reach its service.')
          const method = typeof message.method === 'string' ? message.method.toUpperCase() : 'GET'
          if (!API_METHODS.includes(method as ApiMethod)) return denied(id, `"${method}" is not a method a package can use.`)
          const path = normaliseApiPath(message.path)
          if (!path) return denied(id, 'That is not a path on the package\'s own service.')
          const request: ApiRequest = { method: method as ApiMethod, path }
          if (message.body !== undefined && message.body !== null) {
            const body = str(message.body)
            if (body === null) return denied(id, 'api.request needs a string body.')
            if (body.length > MAX_API_BODY) return denied(id, `The request is larger than ${MAX_API_BODY / 1024} KiB.`)
            request.body = body
            const type = str(message.contentType)
            request.contentType = type && /^[\w.+-]+\/[\w.+-]+(;\s*charset=[\w-]+)?$/i.test(type) ? type : 'application/json'
          }
          const response = await host.apiRequest(ctx.pkgId, request)
          if (response.body.length > MAX_API_RESPONSE) {
            return denied(id, `The service's answer was larger than ${MAX_API_RESPONSE / 1024} KiB.`)
          }
          return { id, ok: true, value: response }
        }

        default:
          return denied(id, `"${verb}" is not something a package can ask for.`)
      }
    } catch (err) {
      return denied(id, (err as Error).message)
    }
  }
}
