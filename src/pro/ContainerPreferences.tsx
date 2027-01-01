import { useCallback, useEffect, useId, useState } from 'react'
import type { AppProps } from '@/apps/registry'
import { useCloseGuard } from '@/lib/closeGuards'
import { useDesktop } from '@/store/desktop'
import { Box, Button, RadioButton } from '@/widgets/controls'
import { containerApi } from './container'
import './beancontainer.css'

/**
 * BeanContainer's settings, one labelled box each, opened from *Container →
 * Preferences…*. They belong to the container and not to this browser, so the
 * server keeps them.
 *
 * Unlike the desktop's own Preferences, nothing counts until *Confirm*, which
 * saves and closes. Closing any other way with a choice unsaved asks.
 */

const KEEP = [30, 120, 480, 1440]

/** The usual times, the server's own default if it is another, and no end at all. */
const choices = (now: number | null): (number | null)[] => [
  ...(now !== null && !KEEP.includes(now) ? [...KEEP, now].sort((a, b) => a - b) : KEEP),
  null,
]

function label(minutes: number | null): string {
  if (minutes === null) return 'Until I stop it'
  const hours = minutes / 60
  const [n, unit] = Number.isInteger(hours) ? [hours, 'hour'] : [minutes, 'minute']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

export function ContainerPreferences({ windowId }: AppProps) {
  /** What the server has: undefined until it has said. */
  const [saved, setSaved] = useState<number | null | undefined>(undefined)
  /** What is marked here. */
  const [keep, setKeep] = useState<number | null | undefined>(undefined)
  const [busy, setBusy] = useState(true)
  const [problem, setProblem] = useState('')
  const group = useId()

  const load = useCallback(async () => {
    setBusy(true)
    const now = await containerApi.kept()
    setSaved(now)
    setKeep(now)
    setProblem(now === undefined ? 'Your settings could not be read from the server.' : '')
    setBusy(false)
  }, [])
  useEffect(() => void load(), [load])

  const dirty = keep !== saved

  const save = async (): Promise<boolean> => {
    if (keep === undefined) return false
    setBusy(true)
    setProblem('')
    try {
      await containerApi.keep(keep)
      setSaved(keep)
      return true
    } catch (e) {
      setProblem((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  /** Past the guard, which would ask about what has just been saved. */
  const confirm = async () => {
    if (!dirty || (await save())) useDesktop.getState().closeWindow(windowId)
  }

  useCloseGuard(windowId, async () => {
    if (!dirty) return true
    const answer = await useDesktop
      .getState()
      .showAlert('warn', 'BeanContainer Preferences', 'Save your changes before closing?', ['Cancel', "Don't save", 'Save'], 2)
    return answer === 1 || (answer === 2 && (await save()))
  })

  return (
    <div className="bc-prefs b-scroll">
      <Box label="Keep running">
        {keep !== undefined && (
          <div className="bc-prefs-choices" role="radiogroup" aria-label="Keep running">
            {choices(saved ?? null).map((m) => (
              <RadioButton
                key={String(m)}
                name={group}
                label={label(m)}
                value={String(m)}
                checked={keep === m}
                disabled={busy}
                onChange={() => setKeep(m)}
              />
            ))}
          </div>
        )}
        {keep === undefined && !busy && <Button onClick={() => void load()}>Try Again</Button>}
        <p className="bc-prefs-note">
          How long your container runs after you close its window or log out. When the time is up, running programs
          end. Your files and what you installed are kept.
        </p>
      </Box>
      <div className="bc-prefs-foot">
        {problem && <span role="alert">{problem}</span>}
        <Button isDefault disabled={keep === undefined || busy} onClick={() => void confirm()}>
          Confirm
        </Button>
      </div>
    </div>
  )
}
