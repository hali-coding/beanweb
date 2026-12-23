/**
 * The user's Linux container, as the shared desktop has to know of it: only
 * that a factory reset is to take it along.
 *
 * The desktop edition has none and installs nothing here. The Pro edition does
 * (`pro/container.ts`) when the policy gives the user one. Same shape and same
 * reason as `lib/session.ts`: the shared desktop carries no Pro code.
 */
export interface UserContainer {
  /** Remove it and everything in it, its storage too. Rejects with a sentence for the user. */
  erase(): Promise<void>
}

let container: UserContainer | null = null

export function setContainer(next: UserContainer | null) {
  container = next
}

export function getContainer(): UserContainer | null {
  return container
}
