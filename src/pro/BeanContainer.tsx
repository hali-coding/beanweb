import { useCallback, useEffect, useRef, useState } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { IconProps } from '@/lib/icons'
import { launchApp, registerApp, type AppProps } from '@/apps/registry'
import { useDesktop } from '@/store/desktop'
import { Button } from '@/widgets/controls'
import { MenuBar } from '@/widgets/Menu'
import { setContainer } from '@/lib/container'
import { BEANCONTAINER, listInApps } from './appListing'
import { ContainerPreferences } from './ContainerPreferences'
import { attachUrl, CLOSE, containerApi, FIRST, newShell, windowId } from './container'
import './beancontainer.css'

/**
 * A Linux machine of one's own, running on the server (`proshell/README.md`),
 * with a shell in each tab.
 *
 * The window is a view of them and nothing more: closing it leaves the shells
 * running for as long as its Preferences say, and the next one, in any browser,
 * finds the same tabs. So there is no close guard, though there may well be
 * work in there. Closing a *tab* does end its shell, and asks if it is busy.
 *
 * xterm.js owns the screen and React never draws a character of it. What React
 * has is the one notice over it, for when there is no shell to show.
 */

/** Between tries when the connection drops, then every last one of these. */
const RETRY_MS = [500, 1000, 2000, 5000, 10_000]

/**
 * Keys no keyboard has, for scrolling the history tmux keeps on the server:
 * three lines up, three down, and back to the prompt. `proshell/image/tmux.conf`
 * is what understands them.
 */
const WHEEL = { up: '\x1b[9001~', down: '\x1b[9002~', home: '\x1b[9003~' }

const STEPS: Record<string, number | undefined> = { ArrowLeft: -1, ArrowRight: 1 }

const PREFERENCES = 'beancontainer-preferences'

type Notice = { text: string; button?: string } | null

const KEPT = 'Everything running in your container will be stopped. Your files and what you installed are kept.'

/** What ends the shell, and what is said about it. Without `done`, a new one follows. */
const ENDINGS = {
  stop: {
    title: 'Stop Container',
    text: KEPT,
    button: 'Stop',
    doing: 'Stopping your container…',
    call: 'stop',
    done: { text: 'Your container is stopped.', button: 'Start' },
  },
  restart: {
    title: 'Restart Container',
    text: KEPT,
    button: 'Restart',
    doing: 'Restarting your container…',
    call: 'stop',
    done: null,
  },
  reset: {
    title: 'Reset Container',
    text:
      'Your container will be thrown away and replaced by a new one.\n\n' +
      'Everything you installed and every file is lost, except what is in ~/storage. This cannot be undone.',
    button: 'Reset',
    doing: 'Resetting your container…',
    call: 'reset',
    done: null,
  },
} as const

/** Alt is the desktop's; and a browser has no copy or paste keys Linux does not want. */
function keyFor(e: KeyboardEvent): 'desktop' | 'copy' | 'paste' | null {
  if (e.altKey && !e.ctrlKey && (e.key.toLowerCase() === 'w' || e.key === 'Tab')) return 'desktop'
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') return 'copy'
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') return 'paste'
  return null
}

/** What the menus and the window need of a tab. */
interface Handle {
  term: Terminal | null
}

interface ShellViewProps {
  name: string
  /** What is said until the shell answers. */
  first: string
  shown: boolean
  /** The keyboard is this window's. */
  active: boolean
  handle: (name: string, handle: Handle | null) => void
  /** The shell ended by itself. True if that closed the tab, and false to say so in it. */
  onEnded: (name: string) => boolean
  /** Shift and an arrow, as in Konsole. False if there is nowhere to go. */
  onStep: (by: number) => boolean
}

/** One tab: a terminal and its connection, kept while another tab is in front. */
function ShellView({ name, first, shown, active, handle, onEnded, onStep }: ShellViewProps) {
  const [notice, setNotice] = useState<Notice>({ text: first })
  const screen = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal | null>(null)
  const reopen = useRef(() => {})
  const front = shown && active
  /** For the terminal's handlers, which are made once. */
  const now = useRef({ front, onEnded, onStep })
  useEffect(() => {
    now.current = { front, onEnded, onStep }
  })

  useEffect(() => {
    let over = false
    let tidy = () => {}
    void import('./xterm').then(
      ({ Terminal, FitAddon, AttachAddon }) => {
        if (over || !screen.current) return
        const t = new Terminal({
          fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-fixed') || 'monospace',
          fontSize: 13,
          scrollback: 0, // the history is tmux's: see WHEEL
          cursorBlink: true,
          theme: { background: '#101010', foreground: '#e6e6e6', cursor: '#5ee06a' },
        })
        const fit = new FitAddon()
        t.loadAddon(fit)
        t.open(screen.current)
        fit.fit()
        term.current = t
        handle(name, { term: t })

        let socket: WebSocket | null = null
        let id = ''
        let tries = 0
        let timer: ReturnType<typeof setTimeout> | undefined

        const open = () => {
          clearTimeout(timer)
          if (over || (socket && socket.readyState <= WebSocket.OPEN)) return
          id = windowId()
          const ws = new WebSocket(attachUrl(id, name, t.cols, t.rows))
          socket = ws
          let answered = false
          ws.addEventListener('open', () => {
            if (socket !== ws) return
            t.reset()
            t.loadAddon(new AttachAddon(ws))
          })
          // Open only means the server was reached; the first bytes are the shell.
          ws.addEventListener('message', () => {
            if (answered || socket !== ws) return
            answered = true
            tries = 0
            setNotice(null)
          })
          ws.addEventListener('close', ({ code, reason }) => {
            if (over || socket !== ws) return
            socket = null
            if (code === CLOSE.ended) {
              if (!now.current.onEnded(name)) setNotice({ text: 'The shell has ended.', button: 'New Shell' })
            } else if (code === CLOSE.notAllowed) setNotice({ text: reason })
            else if (code === CLOSE.refused) setNotice({ text: reason, button: 'Try Again' })
            else {
              const waiting = code === CLOSE.retry
              setNotice({ text: waiting ? reason : 'Connecting to your container…', button: 'Try Now' })
              timer = setTimeout(open, waiting ? 5000 : RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)])
            }
          })
        }
        const cut = () => {
          clearTimeout(timer)
          const ws = socket
          socket = null // so that its close event is nobody's
          ws?.close()
        }
        reopen.current = open

        t.attachCustomKeyEventHandler((e) => {
          const step = e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey ? STEPS[e.key] : undefined
          if (step && e.type === 'keydown' && now.current.onStep(step)) {
            e.preventDefault()
            return false
          }
          const key = keyFor(e)
          if (key === 'copy') {
            e.preventDefault() // the browser's own is its developer tools
            if (e.type === 'keydown') void copy(t)
          }
          // Typing goes to the prompt, wherever the view had been scrolled to.
          if (key === null && scrolled && e.type === 'keydown' && !/^(Shift|Control|Alt|Meta)$/.test(e.key)) {
            scrolled = false
            send(WHEEL.home)
          }
          return key === null
        })

        let scrolled = false
        let turned = 0
        const send = (data: string) => socket?.readyState === WebSocket.OPEN && socket.send(data)
        t.attachCustomWheelEventHandler((e) => {
          e.preventDefault()
          // In lines, whichever unit this mouse counts in; sent three at a time.
          turned += e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY / 16 : e.deltaY
          const steps = Math.trunc(turned / 3)
          turned -= steps * 3
          if (steps < 0) scrolled = true
          if (steps) send((steps < 0 ? WHEEL.up : WHEEL.down).repeat(Math.min(Math.abs(steps), 40)))
          return false
        })

        // A size is worth telling once it has settled, not on every frame of a
        // drag: each one redraws the whole screen on the other side.
        let settle: ReturnType<typeof setTimeout> | undefined
        const sizes = new ResizeObserver(() => {
          clearTimeout(settle)
          settle = setTimeout(() => fit.fit(), 80)
        })
        sizes.observe(screen.current)
        t.onResize(({ cols, rows }) => {
          if (socket?.readyState === WebSocket.OPEN) void containerApi.resize(id, cols, rows).catch(() => undefined)
        })

        open()
        if (now.current.front) t.focus()
        tidy = () => {
          cut()
          clearTimeout(settle)
          sizes.disconnect()
          t.dispose()
          term.current = null
          handle(name, null)
        }
      },
      () => setNotice({ text: 'The terminal could not be loaded. Close this window and open it again.' }),
    )
    return () => {
      over = true
      tidy()
    }
  }, [name, handle])

  useEffect(() => {
    if (front && !notice) term.current?.focus()
  }, [front, notice])

  return (
    <div className="bc-shell" data-shown={shown} role="tabpanel" aria-hidden={!shown}>
      <div className="bc-screen" ref={screen} />
      {notice && shown && (
        <NoticeBox
          notice={notice}
          onPress={() => {
            setNotice({ text: 'Connecting to your container…' })
            reopen.current()
          }}
        />
      )}
    </div>
  )
}

const NoticeBox = ({ notice, onPress }: { notice: NonNullable<Notice>; onPress: () => void }) => (
  <div className="bc-notice bevel-raised" role="status">
    <span>{notice.text}</span>
    {notice.button && <Button onClick={onPress}>{notice.button}</Button>}
  </div>
)

interface Tab {
  name: string
  /** What it is called here. It keeps it as others come and go. */
  number: number
  /** Which look at the server it is from: after a restart the same name is another shell. */
  round: number
}

/** jsdom has no such thing. */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })

const STARTING = 'Starting your container…'
/**
 * How many a window opens. One that finds more shows them all, as a shell left
 * out would run on unseen. The server's own limit is for a user's windows together.
 */
const MAX_TABS = 12

export function BeanContainer({ windowId: win }: AppProps) {
  /** None while the container is being asked, started or stopped. */
  const [tabs, setTabs] = useState<Tab[]>([])
  const [current, setCurrent] = useState('')
  const [notice, setNotice] = useState<Notice>({ text: STARTING })
  const handles = useRef(new Map<string, Handle>())
  /** The tabs as they stand, for what happens outside a render: several shells end at once when a container stops. */
  const live = useRef<Tab[]>([])
  const active = useDesktop((s) => s.activeId === win)

  const show = useCallback((next: Tab[]) => {
    live.current = next
    setTabs(next)
  }, [])

  const handle = useCallback((name: string, h: Handle | null) => {
    if (h) handles.current.set(name, h)
    else handles.current.delete(name)
  }, [])

  const looking = useRef(0)
  /** Show the shells there are, or open the first. */
  const load = useCallback(async () => {
    const mine = ++looking.current
    setNotice({ text: STARTING })
    const found = await containerApi.shells()
    if (mine !== looking.current) return
    // Not the same as none: opening the first would hide the others.
    if (!found) return setNotice({ text: 'Your shells could not be listed.', button: 'Try Again' })
    const names = found.length ? found.map((s) => s.name) : [FIRST]
    show(names.map((name, i) => ({ name, number: i + 1, round: mine })))
    setCurrent(names[0])
    setNotice(null)
  }, [show])
  useEffect(() => {
    void load()
    return () => void looking.current++
  }, [load])

  const add = useCallback(() => {
    if (!live.current.length || live.current.length >= MAX_TABS) return
    const used = new Set(live.current.map((t) => t.number))
    let number = 1
    while (used.has(number)) number++
    const tab = { name: newShell(), number, round: looking.current }
    show([...live.current, tab])
    setCurrent(tab.name)
  }, [show])

  /** Take a tab away, unless it is the last one. */
  const drop = useCallback(
    (name: string) => {
      const at = live.current.findIndex((t) => t.name === name)
      if (at < 0 || live.current.length === 1) return false
      const rest = live.current.filter((t) => t.name !== name)
      show(rest)
      setCurrent((c) => (c === name ? rest[Math.min(at, rest.length - 1)].name : c))
      return true
    },
    [show],
  )

  const closeTab = useCallback(
    async (tab: Tab) => {
      const { showAlert } = useDesktop.getState()
      const shells = await containerApi.shells()
      const shell = shells?.find((s) => s.name === tab.name)
      // Asked every time. Not known counts as busy: it may be somebody's work.
      const busy = !shells || !!shell?.busy
      const text = busy
        ? `${shell?.command || 'Something'} may still be running in Shell ${tab.number}. Closing the tab ends it.`
        : `Close Shell ${tab.number}? Anything it runs in the background ends too.`
      if ((await showAlert('warn', 'Close Tab', text, ['Cancel', 'Close Tab'], busy ? 0 : 1)) !== 1) return
      try {
        await containerApi.end(tab.name)
        drop(tab.name)
      } catch (e) {
        void showAlert('stop', 'BeanContainer', (e as Error).message)
      }
    },
    [drop],
  )

  const step = useCallback(
    (by: number) => {
      const { length } = live.current
      if (length < 2) return false
      setCurrent((c) => live.current[(live.current.findIndex((t) => t.name === c) + by + length) % length].name)
      return true
    },
    [],
  )

  const ask = useCallback(async (what: keyof typeof ENDINGS) => {
    const { title, text, button, doing, call, done } = ENDINGS[what]
    const answer = await useDesktop.getState().showAlert(what === 'reset' ? 'stop' : 'warn', title, text, ['Cancel', button], 0)
    if (answer !== 1) return
    // With their tabs gone, how the shells end is nobody's to hear.
    looking.current++
    show([])
    setNotice({ text: doing })
    try {
      await containerApi[call]()
      if (done) setNotice(done)
      else void load()
    } catch (e) {
      setNotice({ text: (e as Error).message, button: 'Try Again' })
    }
  }, [load, show])

  const term = () => handles.current.get(current)?.term
  const tab = tabs.find((t) => t.name === current)

  return (
    <>
      <MenuBar
        menus={[
          {
            title: 'Container',
            items: [
              { label: 'New Tab', disabled: !tabs.length || tabs.length >= MAX_TABS, onSelect: add },
              { label: 'Close Tab', disabled: !tab || tabs.length < 2, onSelect: () => tab && void closeTab(tab) },
              { label: 'Next Tab', shortcut: 'Shift+→', disabled: tabs.length < 2, onSelect: () => void step(1) },
              { label: 'Previous Tab', shortcut: 'Shift+←', disabled: tabs.length < 2, onSelect: () => void step(-1) },
              { separator: true },
              { label: 'Stop…', onSelect: () => void ask('stop') },
              { label: 'Restart…', onSelect: () => void ask('restart') },
              { label: 'Reset…', onSelect: () => void ask('reset') },
              { separator: true },
              { label: 'Preferences…', onSelect: () => void launchApp(PREFERENCES) },
              { separator: true },
              { label: 'Close', shortcut: 'Alt+W', onSelect: () => void useDesktop.getState().requestClose(win) },
            ],
          },
          {
            title: 'Edit',
            items: [
              { label: 'Copy', shortcut: 'Ctrl+Shift+C', onSelect: () => void copy(term()) },
              { label: 'Paste', shortcut: 'Ctrl+Shift+V', onSelect: () => void paste(term()) },
              { label: 'Select All', onSelect: () => term()?.selectAll() },
            ],
          },
        ]}
      />
      <div className="bc-tabs">
        <div className="bc-tablist" role="tablist" aria-label="Shells">
          {tabs.map((t) => (
            <span key={t.name} className="bc-tab" data-selected={t.name === current} ref={t.name === current ? intoView : undefined}>
              <button type="button" role="tab" aria-selected={t.name === current} onClick={() => setCurrent(t.name)}>
                Shell {t.number}
              </button>
              {tabs.length > 1 && (
                <button type="button" className="bc-tab-close" aria-label={`Close Shell ${t.number}`} onClick={() => void closeTab(t)}>
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
        <button type="button" className="bc-tab-new" aria-label="New Tab" title="New Tab" disabled={!tabs.length || tabs.length >= MAX_TABS} onClick={add}>
          +
        </button>
      </div>
      <div className="bc">
        {tabs.map((t) => (
          <ShellView
            key={`${t.round} ${t.name}`}
            name={t.name}
            first={STARTING}
            shown={t.name === current}
            active={active}
            handle={handle}
            onEnded={drop}
            onStep={step}
          />
        ))}
        {notice && <NoticeBox notice={notice} onPress={() => void load()} />}
      </div>
    </>
  )
}

const cannot = (what: string, key: string) =>
  void useDesktop.getState().showAlert('info', 'BeanContainer', `This browser does not let a menu ${what}. Use ${key} instead.`)

async function copy(t: Terminal | null | undefined) {
  const text = t?.getSelection()
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    cannot('copy', "the browser's own Copy")
  }
}

async function paste(t: Terminal | null | undefined) {
  if (!t) return
  try {
    t.paste(await navigator.clipboard.readText())
    t.focus()
  } catch {
    cannot('paste', 'Ctrl+Shift+V')
  }
}

/** Terminal's screen with a second one behind it. Original artwork, 32-unit grid. */
function BeanContainerIcon({ size = 32, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden="true">
      <path d="M3 10l13-6 13 6v13l-13 6-13-6z" fill="#336698" stroke="#000" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M3 10l13 6 13-6-13-6z" fill="#ffc900" stroke="#000" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M16 16v13" stroke="#000" strokeWidth="1.5" />
      <path d="M6.5 16l4 4-4 .5" fill="none" stroke="#5ee06a" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M19 24l6-2.8" stroke="#5ee06a" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/** Called by `pro/main.tsx` before the desktop's first render, so a startup list can name it. */
export function installBeanContainer(allowed: boolean) {
  listInApps(BEANCONTAINER, allowed)
  if (!allowed) return
  registerApp({
    id: BEANCONTAINER.id,
    name: 'BeanContainer',
    component: BeanContainer,
    icon: BeanContainerIcon,
    defaultW: 680,
    defaultH: 440,
    minW: 320,
    minH: 180,
    singleton: true,
  })
  registerApp({
    id: PREFERENCES,
    name: 'BeanContainer Preferences',
    component: ContainerPreferences,
    icon: BeanContainerIcon,
    hidden: true,
    defaultW: 340,
    defaultH: 290,
    minW: 260,
    minH: 180,
    singleton: true,
  })
  setContainer({
    async erase() {
      listInApps(BEANCONTAINER, true)
      await containerApi.erase()
    },
  })
}
