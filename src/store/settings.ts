import { create } from 'zustand'
import { DEFAULT_MODEL } from '@/lib/models'
import { isSealed, seal, unseal, type Sealed } from '@/lib/keystore'
import type { Theme } from '@/lib/theme'
import { kv, registerPendingWriter } from '@/lib/storage'
import { isPro } from '@/lib/edition'

/** How the Deskbar writes the time. */
export type ClockFormat = '12h' | '24h'

/**
 * What this locale already does, which is what the clock did before there was
 * a setting. Used as the default so switching the desktop on for the first
 * time never changes the time under someone -- the setting exists to disagree
 * with the locale, not to impose a format on everyone who never opens it.
 */
function localeClockFormat(): ClockFormat {
  try {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12
      ? '12h'
      : '24h'
  } catch {
    return '24h'
  }
}

export const DEFAULT_CLOCK: ClockFormat = localeClockFormat()

/** How Tracker lays out a folder. One setting for every Tracker window. */
export type TrackerView = 'icon' | 'list'

/**
 * Desktop settings, persisted to localStorage.
 *
 * The Anthropic API key is supplied by the user and lives only in this browser:
 * BeanWeb has no backend, so there is nowhere else to put it. It is not written
 * out in the clear, though -- `lib/keystore.ts` seals it against a
 * non-extractable key held in IndexedDB, and only the ciphertext reaches
 * localStorage. That keeps it out of a profile dump or a glance at devtools; it
 * is no defence against a script on the page, which can call `unseal` as easily
 * as this file does. Never ship a build with a key baked in, and never commit
 * one.
 *
 * Sealing is asynchronous, so the key is the one field that cannot be there on
 * the first tick: `load()` returns the rest synchronously and `keyReady`
 * resolves once the key has been decrypted into the store. Anything that needs
 * the key at boot must await it -- see `apps/Claude.tsx`.
 *
 * The theme is here rather than in `desktop.ts` because it outlives a session,
 * and it is a plain string: nothing in this file touches the DOM, so a test can
 * flip the theme without a document. Painting it is `shell/ThemeCurtain`'s job.
 */

const STORAGE_KEY = 'beanweb.settings.v1'

interface Persisted {
  apiKey: string
  /** Selected chat model. Defaults to the cheapest one we know a price for. */
  model: string
  /** Light unless the user has said otherwise -- R5 only ever had the one. */
  theme: Theme
  /** 12- or 24-hour Deskbar clock; the locale's own habit until changed. */
  clock: ClockFormat
  /** Icon or list view, for every Tracker window -- R5 kept it per folder. */
  trackerView: TrackerView
  /** App ids pinned to the desktop, in the order they were pinned. */
  pinned: string[]
  /** App ids opened on every boot, in launch order -- the last one is in front. */
  startup: string[]
}

/**
 * What is actually written. The key is sealed and the rest are not:
 * `index.html` reads the theme back before React boots to stamp the root, and
 * it cannot await a decrypt to do it.
 */
interface Record_ {
  key: Sealed | null
  model: string
  theme: Theme
  clock: ClockFormat
  trackerView: TrackerView
  pinned: string[]
  startup: string[]
}

/**
 * What every setting is on a desktop nobody has touched. `load()` falls back to
 * these and `reset()` restores them, so a factory reset and a first boot cannot
 * disagree. Typed as `Persisted` on purpose: a new setting does not compile
 * until it has a default here, which is what stops one surviving a reset.
 */
const DEFAULTS: Persisted = {
  apiKey: '',
  model: DEFAULT_MODEL,
  theme: 'light',
  clock: DEFAULT_CLOCK,
  trackerView: 'icon',
  pinned: [],
  // A home Tracker, which is what every boot opened before this was a setting.
  startup: ['tracker'],
}

function readRecord(): Partial<Record_> & { apiKey?: unknown } {
  try {
    const raw = kv.get(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as Partial<Record_>) : {}
  } catch {
    return {}
  }
}

/*
 * There is no version inside the payload and no migrate step: every field is
 * validated on the way in, so a record written before a field existed simply
 * reads back as that field's default. Adding a field stays backwards
 * compatible as long as it is validated here too.
 *
 * `apiKey` is the one field read from a shape that is no longer written -- a
 * record from before sealing existed holds it as plain text. It is adopted here
 * and `hydrateKey` immediately rewrites the record sealed, which is what clears
 * the old plaintext off the disk.
 */
function load(): Persisted {
  const parsed = readRecord()
  return {
    apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : DEFAULTS.apiKey,
    model: typeof parsed.model === 'string' && parsed.model ? parsed.model : DEFAULTS.model,
    theme: parsed.theme === 'dark' ? 'dark' : DEFAULTS.theme,
    clock: parsed.clock === '12h' || parsed.clock === '24h' ? parsed.clock : DEFAULTS.clock,
    trackerView: parsed.trackerView === 'list' ? 'list' : DEFAULTS.trackerView,
    // Ids only, deduped. An id whose app is not registered -- a package since
    // removed -- is kept and simply not drawn, so reinstalling brings it back.
    pinned: Array.isArray(parsed.pinned)
      ? [...new Set(parsed.pinned.filter((id): id is string => typeof id === 'string' && id !== ''))]
      : DEFAULTS.pinned,
    // Missing is not the same as empty. A record from before this setting
    // existed has no field and boots as it always did, on a home Tracker; an
    // empty array is someone who unticked everything and wants a bare desktop.
    startup: Array.isArray(parsed.startup)
      ? [...new Set(parsed.startup.filter((id): id is string => typeof id === 'string' && id !== ''))]
      : [...DEFAULTS.startup],
  }
}

/**
 * Set once anything writes `apiKey` -- a key typed, a key cleared, a factory
 * reset. The boot-time unseal is slow enough to lose that race, and the newer
 * intent has to win it: adopting the decrypted key afterwards would restore a
 * credential the user had just removed, and the next unrelated commit would
 * seal it back onto the disk.
 */
let keyTouched = false

let saveTimer: number | undefined
/** Every commit takes a ticket. Sealing is async, so a write that returns to
 *  find a newer commit behind it drops its result rather than clobbering it. */
let generation = 0
/** The state a pending timer will write, so `kv.flush()` can write it now. */
let unsaved: { state: Persisted; mine: number } | null = null

function persist(state: Persisted) {
  clearTimeout(saveTimer)
  const mine = ++generation
  unsaved = { state, mine }
  saveTimer = setTimeout(writeNow, 250) as unknown as number
}

function writeNow(): Promise<void> {
  clearTimeout(saveTimer)
  if (!unsaved) return Promise.resolve()
  const { state, mine } = unsaved
  unsaved = null
  return writeRecord(state, mine)
}

registerPendingWriter(writeNow)

async function writeRecord(state: Persisted, mine: number) {
  // A browser that cannot seal gets `null`, and the key stays in memory for the
  // session. Falling back to plain text is the one thing this must not do.
  //
  // The Pro edition never writes it at all. Its records live on a server, and
  // the sealing key is one browser's -- a roaming ciphertext nobody else can
  // open is worth less than nothing. Claude is not offered there yet anyway.
  const key = state.apiKey && !isPro ? await seal(state.apiKey) : null
  if (mine !== generation) return
  const record: Record_ = {
    key,
    model: state.model,
    theme: state.theme,
    clock: state.clock,
    trackerView: state.trackerView,
    pinned: state.pinned,
    startup: state.startup,
  }
  kv.set(STORAGE_KEY, JSON.stringify(record))
}

interface SettingsStore extends Persisted {
  setApiKey: (key: string) => void
  clearApiKey: () => void
  setModel: (model: string) => void
  setTheme: (theme: Theme) => void
  toggleTheme: () => void
  setClock: (clock: ClockFormat) => void
  setTrackerView: (view: TrackerView) => void
  pinApp: (id: string) => void
  unpinApp: (id: string) => void
  /** Open `id` on every boot from now on, or stop doing so. */
  setStartup: (id: string, on: boolean) => void
  /** Every setting back to `DEFAULTS`, the API key included. Factory reset. */
  reset: () => void
}

/**
 * The persisted subset of the store. Every mutator writes through this rather
 * than rebuilding the record inline, so adding a field means editing one place
 * instead of remembering to thread it through each setter.
 */
function snapshot(s: SettingsStore): Persisted {
  return {
    apiKey: s.apiKey,
    model: s.model,
    theme: s.theme,
    clock: s.clock,
    trackerView: s.trackerView,
    pinned: s.pinned,
    startup: s.startup,
  }
}

export const useSettings = create<SettingsStore>((set, get) => {
  /* set() first, then persist the state that results. The write is debounced
     250 ms, so the order costs nothing and the setters stay one-liners. */
  const commit = (patch: Partial<Persisted>) => {
    if ('apiKey' in patch) keyTouched = true
    set(patch)
    persist(snapshot(get()))
  }

  return {
    ...load(),

    setApiKey: (key) => commit({ apiKey: key.trim() }),
    clearApiKey: () => commit({ apiKey: '' }),
    setModel: (model) => commit({ model }),
    setTheme: (theme) => commit({ theme }),
    toggleTheme: () => commit({ theme: get().theme === 'dark' ? 'light' : 'dark' }),
    setClock: (clock) => commit({ clock }),
    setTrackerView: (trackerView) => commit({ trackerView }),
    pinApp: (id) => {
      if (!get().pinned.includes(id)) commit({ pinned: [...get().pinned, id] })
    },
    unpinApp: (id) => {
      if (get().pinned.includes(id)) commit({ pinned: get().pinned.filter((p) => p !== id) })
    },
    setStartup: (id, on) => {
      const { startup } = get()
      if (on && !startup.includes(id)) commit({ startup: [...startup, id] })
      if (!on && startup.includes(id)) commit({ startup: startup.filter((p) => p !== id) })
    },
    // Fresh arrays, never the DEFAULTS ones themselves: the setters spread into
    // new ones anyway, but a shared default is one careless push from a leak.
    reset: () => commit({ ...DEFAULTS, pinned: [], startup: [...DEFAULTS.startup] }),
  }
})

/**
 * Decrypt the stored key into the store, or migrate a plaintext record.
 *
 * Runs once at module load and never again -- the key outlives the session, and
 * a second unseal would only race the user typing a new one. It resolves rather
 * than rejects on every failure: a browser that cannot decrypt is in exactly the
 * state of a browser that never had a key, which the Claude app already handles
 * by asking for one.
 */
async function hydrateKey() {
  const record = readRecord()

  // Plaintext record from before sealing existed: `load()` already adopted the
  // key into the store, so committing it writes the sealed shape and drops the
  // clear-text field. Deliberately unconditional -- if this browser cannot seal,
  // the rewrite still removes the plaintext, which is the point.
  if (typeof record.apiKey === 'string' && record.apiKey) {
    persist(snapshot(useSettings.getState()))
    return
  }

  if (!isSealed(record.key)) return
  const plain = await unseal(record.key)
  // Anything that wrote the key during the decrypt wins -- a key typed, a key
  // cleared, a factory reset. Checking for an empty `apiKey` instead is the
  // trap: a clear and a reset both leave it empty, and this would put the old
  // key straight back. Each of those has already persisted its own commit.
  if (plain && !keyTouched) useSettings.setState({ apiKey: plain })
}

/** Resolves when the stored key has been decrypted into the store, or when it is
 *  settled that there is none. Await before reading `apiKey` at boot. */
export const keyReady: Promise<void> = hydrateKey()

/** Never render a key in full; this is what the UI shows instead. */
export function maskKey(key: string): string {
  if (!key) return 'not set'
  return key.length <= 12 ? '••••' : `${key.slice(0, 7)}…${key.slice(-4)}`
}
