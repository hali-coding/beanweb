import { useState, type ReactNode } from 'react'
import { useCloseGuard } from '@/lib/closeGuards'
import { useDesktop } from '@/store/desktop'
import { Box, Button, CheckBox, TextControl } from '@/widgets/controls'
import type { DriveForm as Form, DriveSettings, DriveWrites } from './api'
import './drives.css'

/**
 * A drive's settings, for one's own (`DriveSettings.tsx`) and for an
 * organisation's (`OrgDrives.tsx`).
 *
 * The keys are only ever written: the server does not give them back, so what
 * it has is shown as the end of one, and left empty they stay as they are.
 */

const NEW: DriveSettings = { name: '', endpoint: '', region: '', bucket: '', prefix: '', pathStyle: true, readOnly: false }

/** What the answer means for whoever is going to use it. */
export const WRITES: Record<DriveWrites, string> = {
  safe: 'Connected. Files can be read and changed.',
  off: 'Connected. Files can be read.',
  denied: 'Connected. The keys may read and not write, so this drive is read only.',
  unsafe:
    'Connected. This storage server replaces a file without checking whether someone changed it in the meantime, so this drive is read only.',
}

interface Props {
  windowId: string
  /** What the server has; null for a new drive. */
  saved: (DriveSettings & { keyHint: string | null }) | null
  test: (form: Form) => Promise<DriveWrites>
  save: (form: Form) => Promise<DriveWrites>
  /** More to set, and whether that has been changed. */
  children?: ReactNode
  changed?: boolean
  /** In the way of saving, in words. */
  refuse?: (form: Form) => string | null
}

export function DriveForm({ windowId, saved, test, save, children, changed = false, refuse }: Props) {
  const [form, setForm] = useState<DriveSettings>(() => {
    if (!saved) return NEW
    const { keyHint: _, ...settings } = saved
    return settings
  })
  const [start] = useState(form)
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null)

  const all: Form = { ...form, accessKeyId, secretAccessKey }
  const dirty = changed || Boolean(accessKeyId || secretAccessKey) || (Object.keys(form) as (keyof DriveSettings)[]).some((k) => form[k] !== start[k])
  const set = (patch: Partial<DriveSettings>) => {
    setForm({ ...form, ...patch })
    setSaid(null)
  }
  const text = (key: 'name' | 'endpoint' | 'region' | 'bucket' | 'prefix', label: string, placeholder = '') => (
    <label className="b-field">
      <span>{label}</span>
      <TextControl autoComplete="off" spellCheck={false} placeholder={placeholder} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </label>
  )

  const run = async (what: 'test' | 'save'): Promise<DriveWrites | null> => {
    if (busy) return null
    setBusy(what)
    setSaid(null)
    try {
      const no = refuse?.(all)
      if (no) throw new Error(no)
      const writes = await (what === 'test' ? test : save)(all)
      setSaid({ text: WRITES[writes], bad: false })
      return writes
    } catch (e) {
      setSaid({ text: (e as Error).message, bad: true })
      return null
    } finally {
      setBusy(null)
    }
  }

  const keep = async (): Promise<boolean> => {
    const writes = await run('save')
    // Not what was asked for, so not something to find out later.
    if (writes === 'denied' || writes === 'unsafe') void useDesktop.getState().showAlert('info', form.name.trim(), WRITES[writes])
    return writes !== null
  }

  useCloseGuard(windowId, async () => {
    if (!dirty) return true
    const answer = await useDesktop.getState().showAlert('warn', 'Drive', 'Save your changes before closing?', ['Cancel', "Don't save", 'Save'], 2)
    return answer === 1 || (answer === 2 && (await keep()))
  })

  return (
    <form
      className="drive"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        // Past the guard, which would ask about what has just been saved.
        void keep().then((ok) => ok && useDesktop.getState().closeWindow(windowId))
      }}
    >
      <div className="drive-body b-scroll">
        {text('name', 'Name, as it is shown in the root')}
        <Box label="Bucket">
          <div className="drive-fields">
            {text('endpoint', 'Endpoint', 's3.eu-west-1.amazonaws.com')}
            {text('region', 'Region', 'us-east-1')}
            {text('bucket', 'Bucket')}
            {text('prefix', 'Only this folder in it (optional)')}
          </div>
          <CheckBox label="Bucket name in the path" checked={form.pathStyle} onChange={(e) => set({ pathStyle: e.target.checked })} />
          <p className="drive-note">Right for most servers. Turn it off for one that wants the name in front of the host.</p>
        </Box>
        <Box label="Keys">
          <div className="drive-fields">
            <label className="b-field">
              <span>Access key ID</span>
              <TextControl
                autoComplete="off"
                spellCheck={false}
                placeholder={saved?.keyHint ? `${saved.keyHint} (unchanged)` : ''}
                value={accessKeyId}
                onChange={(e) => {
                  setAccessKeyId(e.target.value)
                  setSaid(null)
                }}
              />
            </label>
            <label className="b-field">
              <span>Secret access key</span>
              <TextControl
                type="password"
                // "off" is not listened to for a password, and this one is not for a browser to keep.
                autoComplete="new-password"
                placeholder={saved?.keyHint ? 'Unchanged' : ''}
                value={secretAccessKey}
                onChange={(e) => {
                  setSecretAccessKey(e.target.value)
                  setSaid(null)
                }}
              />
            </label>
          </div>
          <p className="drive-note">
            {saved && saved.keyHint === null
              ? 'The server cannot read the keys it has any more. Enter them again.'
              : 'Kept encrypted on the server and never shown again. Use keys that reach this bucket and nothing else.'}
          </p>
        </Box>
        <CheckBox label="Read only" checked={form.readOnly} onChange={(e) => set({ readOnly: e.target.checked })} />
        {children}
      </div>
      <div className="drive-foot">
        <p role={said?.bad ? 'alert' : 'status'}>{busy ? 'Asking the storage server…' : said?.text}</p>
        <Button disabled={busy !== null} onClick={() => void run('test')}>Test Connection</Button>
        <Button type="submit" isDefault disabled={busy !== null || !dirty}>{saved ? 'Save' : 'Add Drive'}</Button>
      </div>
    </form>
  )
}
