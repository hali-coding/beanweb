/**
 * Asking a package to save, when it may never answer.
 *
 * The close prompt's *Save* is a message to someone else's code. It has to be
 * waited for -- saving can mean a file panel the user takes a minute over --
 * but a package that has hung must not hold the window, or Shut Down, for
 * ever. So what is limited is *silence*: time while a panel or an alert is up
 * is the user's and does not count, and everything else does.
 */

export type SaveOutcome = 'saved' | 'refused' | 'silent'

export const SILENCE_MS = 8000
const STEP_MS = 250

export interface SaveRequests {
  request(): Promise<SaveOutcome>
  /** The package has heard the request: its silence starts again, once. */
  heard(token: unknown): void
  finished(token: unknown, ok: boolean): void
  /** The window is going: whoever is waiting gets an answer now. */
  dispose(): void
}

export function createSaveRequests(
  send: (token: number) => void,
  /** Whether the user is being asked something, which is not the package's delay. */
  busy: () => boolean,
): SaveRequests {
  let seq = 0
  let current: {
    token: number
    quiet: number
    heard: boolean
    settle: (o: SaveOutcome) => void
  } | null = null

  return {
    request() {
      current?.settle('refused')
      const token = ++seq
      return new Promise<SaveOutcome>((resolve) => {
        const timer = setInterval(() => {
          if (current?.token !== token) return
          current.quiet = busy() ? 0 : current.quiet + STEP_MS
          if (current.quiet >= SILENCE_MS) current.settle('silent')
        }, STEP_MS)
        current = {
          token,
          quiet: 0,
          heard: false,
          settle: (outcome) => {
            clearInterval(timer)
            if (current?.token === token) current = null
            resolve(outcome)
          },
        }
        send(token)
      })
    },
    heard(token) {
      // Once only, or a package could hold the window by repeating itself.
      if (!current || current.token !== token || current.heard) return
      current.heard = true
      current.quiet = 0
    },
    finished(token, ok) {
      if (current && current.token === token) current.settle(ok ? 'saved' : 'refused')
    },
    dispose() {
      current?.settle('refused')
    },
  }
}
