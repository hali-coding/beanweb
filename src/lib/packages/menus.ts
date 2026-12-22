/**
 * A package's menus, as they arrive from its frame.
 *
 * The desktop draws them with its own `MenuBar`, so what crosses is text and
 * an id, never markup or a function. Everything is capped and anything that is
 * not what it should be is dropped: a guest must not be able to push the
 * desktop around with a title a thousand characters long, or crash it with one
 * that is not a string.
 */

export interface GuestMenuItem {
  id?: string
  label?: string
  shortcut?: string
  disabled?: boolean
  checked?: boolean
  separator?: boolean
}

export interface GuestMenu {
  title: string
  items: GuestMenuItem[]
}

export const MAX_MENUS = 8
export const MAX_MENU_ITEMS = 40
const MAX_TITLE = 24
const MAX_LABEL = 64
const MAX_SHORTCUT = 16
const MAX_ITEM_ID = 64

/** One line of plain text, or null. Control and bidi-override characters go. */
export function plainLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim()
  return text ? text.slice(0, max) : null
}

export function readMenuItems(raw: unknown): GuestMenuItem[] {
  if (!Array.isArray(raw)) return []
  const out: GuestMenuItem[] = []
  for (const entry of raw.slice(0, MAX_MENU_ITEMS)) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    if (item.separator === true) {
      out.push({ separator: true })
      continue
    }
    const label = plainLine(item.label, MAX_LABEL)
    const id = typeof item.id === 'string' && item.id.length <= MAX_ITEM_ID ? item.id : null
    if (!label || !id) continue
    const shortcut = plainLine(item.shortcut, MAX_SHORTCUT)
    out.push({
      id,
      label,
      ...(shortcut ? { shortcut } : {}),
      ...(item.disabled === true ? { disabled: true } : {}),
      ...(item.checked === true ? { checked: true } : {}),
    })
  }
  return out
}

export function readMenus(raw: unknown): GuestMenu[] {
  if (!Array.isArray(raw)) return []
  const out: GuestMenu[] = []
  for (const entry of raw.slice(0, MAX_MENUS)) {
    if (!entry || typeof entry !== 'object') continue
    const menu = entry as Record<string, unknown>
    const title = plainLine(menu.title, MAX_TITLE)
    const items = readMenuItems(menu.items)
    if (title && items.length) out.push({ title, items })
  }
  return out
}
