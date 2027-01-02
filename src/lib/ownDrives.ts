import type { ComponentType } from 'react'

/**
 * The S3 drives a user added themselves, as the shared desktop has to know of
 * them: a box in Preferences, and that a factory reset is to disconnect them.
 *
 * The Pro edition installs this (`pro/installDrives.tsx`) when the user has
 * drives at all. Same shape and same reason as `lib/container.ts`.
 */
export interface OwnDrives {
  /** What Preferences shows, or null for someone who may not have any. */
  Box: ComponentType | null
  /** Forget every one of them and its keys. What is in the buckets stays. Rejects with a sentence for the user. */
  disconnect(): Promise<void>
}

let current: OwnDrives | null = null

export function setOwnDrives(next: OwnDrives | null) {
  current = next
}

export function getOwnDrives(): OwnDrives | null {
  return current
}
