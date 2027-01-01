import { useCallback, useEffect, useId, useState } from 'react'
import { Box, Button, RadioButton } from '@/widgets/controls'
import { containerApi } from './container'
import './beancontainer.css'

/**
 * BeanContainer's settings, one labelled box each, opened from *Container →
 * Preferences…*. They belong to the container and not to this browser, so the
 * server keeps them.
 *
 * As in the desktop's own Preferences there is no OK button: a choice is made
 * as it is picked. It is only marked once the server has it, though, as one
 * that was not kept would otherwise look as if it were.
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

export function ContainerPreferences() {
  /** undefined until the server has said. */
  const [keep, setKeep] = useState<number | null | undefined>(undefined)
  const [busy, setBusy] = useState(true)
  const [problem, setProblem] = useState('')
  const group = useId()

  const load = useCallback(async () => {
    setBusy(true)
    const now = await containerApi.kept()
    setKeep(now)
    setProblem(now === undefined ? 'Your settings could not be read from the server.' : '')
    setBusy(false)
  }, [])
  useEffect(() => void load(), [load])

  const choose = async (minutes: number | null) => {
    setBusy(true)
    try {
      await containerApi.keep(minutes)
      setKeep(minutes)
      setProblem('')
    } catch (e) {
      setProblem((e as Error).message)
    }
    setBusy(false)
  }

  return (
    <div className="bc-prefs b-scroll">
      <Box label="Keep running">
        {keep !== undefined && (
          <div className="bc-prefs-choices" role="radiogroup" aria-label="Keep running">
            {choices(keep).map((m) => (
              <RadioButton
                key={String(m)}
                name={group}
                label={label(m)}
                value={String(m)}
                checked={keep === m}
                disabled={busy}
                onChange={() => void choose(m)}
              />
            ))}
          </div>
        )}
        {keep === undefined && !busy && <Button onClick={() => void load()}>Try Again</Button>}
        {problem && <p className="bc-prefs-note" role="alert">{problem}</p>}
        <p className="bc-prefs-note">
          How long your container runs after you close its window or log out. When the time is up, running programs
          end. Your files and what you installed are kept.
        </p>
      </Box>
    </div>
  )
}
