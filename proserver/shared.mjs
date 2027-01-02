import { HttpError } from './http.mjs'

/**
 * Paths on the shared drive, and on people's own (drives.mjs), as a browser may
 * name them.
 *
 * The client resolves paths for its own use, but these rows are read by every
 * desktop in the organisation, so the shape is checked here whatever it did:
 * absolute, no empty, `.` or `..` segment, and no character that would draw
 * one name as another.
 */

export const MAX_SHARED_FILE = 2 * 1024 * 1024
const MAX_NAME = 255
const MAX_PATH_BYTES = 1024
const MAX_DEPTH = 32

// Control characters, and the ones that reorder or hide the text around them.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff\ufffd]/

export function sharedName(name, where = 'the shared drive') {
  if (
    typeof name !== 'string' || !name || name !== name.trim() || name === '.' || name === '..' ||
    name.includes('/') || name.length > MAX_NAME || UNPRINTABLE.test(name)
  ) {
    throw new HttpError(400, `That name cannot be used on ${where}.`)
  }
  return name
}

export function sharedPath(path, where = 'the shared drive') {
  if (typeof path !== 'string' || !path.startsWith('/')) throw new HttpError(400, `not a path on ${where}`)
  const segments = path.slice(1).split('/')
  if (segments.length > MAX_DEPTH || Buffer.byteLength(path) > MAX_PATH_BYTES) {
    throw new HttpError(400, `That path is too long for ${where}.`)
  }
  for (const name of segments) sharedName(name, where)
  return path
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * A file's bytes as text. Anything that is not UTF-8 is refused rather than
 * patched up: each bad byte would become three, and a body within the limit
 * could be stored at three times it.
 */
export function sharedText(bytes, where = 'the shared drive') {
  let text = null
  try {
    text = utf8.decode(bytes)
  } catch {
    /* not text */
  }
  // Postgres cannot store a NUL in text at all.
  if (text === null || text.includes('\0')) throw new HttpError(400, `Only text can be kept on ${where}.`)
  return text
}

export const parentOf = (path) => path.slice(0, path.lastIndexOf('/'))

/** The rungs of shared-drive access, lowest first. */
export const SHARED_ACCESS = ['none', 'read', 'write']
export const widest = (a, b) => (SHARED_ACCESS.indexOf(a) >= SHARED_ACCESS.indexOf(b) ? a : b)
