import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

/**
 * Encryption for the keys to people's drives: AES-256-GCM, a fresh nonce each
 * time, under a key from the server's settings that is never in the database.
 *
 * `about` is authenticated with what is encrypted. It names the drive, whose it
 * is, the field and the endpoint, so a value moved to another row, or a row
 * pointed at another server, does not decrypt.
 *
 * The first key encrypts; the others only decrypt, for changing keys
 * (drive-keys.mjs).
 */

const NONCE = 12
const TAG = 16

/** 32 bytes, as base64. */
export function parseVaultKey(text) {
  const key = Buffer.from(text.trim(), 'base64')
  if (key.length !== 32) throw new Error('expected 32 bytes as base64, from: openssl rand -base64 32')
  return key
}

/** A name for a key that says nothing about it. */
const keyId = (key) => createHmac('sha256', key).update('beanweb drive key id').digest('hex').slice(0, 16)

export function createVault(keys) {
  const known = new Map(keys.map((key) => [keyId(key), key]))
  const current = keyId(keys[0])
  return {
    /** What `seal` uses now, to be stored beside what it returns. */
    keyId: current,
    seal(text, about) {
      const nonce = randomBytes(NONCE)
      const cipher = createCipheriv('aes-256-gcm', known.get(current), nonce, { authTagLength: TAG })
      cipher.setAAD(Buffer.from(about))
      return Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    /** The text, or an error that says nothing but that it could not be opened. */
    open(id, sealed, about) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', known.get(id), sealed.subarray(0, NONCE), { authTagLength: TAG })
        decipher.setAAD(Buffer.from(about))
        decipher.setAuthTag(sealed.subarray(-TAG))
        return Buffer.concat([decipher.update(sealed.subarray(NONCE, -TAG)), decipher.final()]).toString('utf8')
      } catch {
        throw new Error('not encrypted with a key this server has')
      }
    },
  }
}
