import { unzipSync, zipSync } from 'fflate'

import type { PayloadBackend } from '@/lib/storage'
import type { PackageFiles } from '@/lib/packages/types'
import { deletePayloadBytes, readPayloadBytes, writePayloadBytes } from './api'

/**
 * Package payloads on the server, beside the user's other records. Sent as
 * one zip per package -- the server stores it as opaque bytes and never looks
 * inside, the archive format being the client's business. `level: 0`: the
 * files came out of a compressed `.pkg` and most of them will not shrink
 * again, so this is about framing, not size.
 */
export const serverPayloads: PayloadBackend = {
  read: async (id) => {
    const bytes = await readPayloadBytes(id).catch(() => null)
    if (!bytes) return null
    try {
      return unzipSync(bytes) as PackageFiles
    } catch {
      return null
    }
  },
  write: (id, files) => writePayloadBytes(id, zipSync(files, { level: 0 })).catch(() => false),
  delete: (id) => deletePayloadBytes(id).catch(() => false),
}
