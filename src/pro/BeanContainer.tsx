import { useCallback, useEffect, useRef, useState } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { IconProps } from '@/lib/icons'
import { registerApp, type AppProps } from '@/apps/registry'
import { useDesktop } from '@/store/desktop'
import { Button } from '@/widgets/controls'
import { MenuBar } from '@/widgets/Menu'
import { setContainer } from '@/lib/container'
import { BEANCONTAINER, listInApps } from './appListing'
import { attachUrl, CLOSE, containerApi, windowId } from './container'
import './beancontainer.css'

/**
 * A Linux shell of one's own, running on the server (`proshell/README.md`).
 *
 * The window is a view of it and nothing more: closing it leaves the shell
 * running for as long as *Keep Running* says, and the next one, in any browser,
 * joins the same shell. So there is no close guard, though there may well be
 * work in there.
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

const KEEP = [30, 120, 480, 1440]

/** The usual times, the server's own default if it is another, and no end at all. */
const keepChoices = (now: number | null | undefined): (number | null)[] => [
  ...(typeof now === 'number' && !KEEP.includes(now) ? [...KEEP, now].sort((a, b) => a - b) : KEEP),
  null,
]

function keepLabel(minutes: number | null): string {
  if (minutes === null) return 'Until I Stop It'
  const hours = minutes / 60
  const [n, unit] = Number.isInteger(hours) ? [hours, 'Hour'] : [minutes, 'Minute']
  return `${n} ${unit}${n === 1 ? '' : 's'} After Closing`
}

/** Alt is the desktop's; and a browser has no copy or paste keys Linux does not want. */
function keyFor(e: KeyboardEvent): 'desktop' | 'copy' | 'paste' | null {
  if (e.altKey && !e.ctrlKey && (e.key.toLowerCase() === 'w' || e.key === 'Tab')) return 'desktop'
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') return 'copy'
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') return 'paste'
  return null
}

export function BeanContainer({ windowId: win }: AppProps) {
  const [notice, setNotice] = useState<Notice>({ text: 'Starting your container…' })
  /** undefined until the server has said. */
  const [keep, setKeep] = useState<number | null | undefined>(undefined)
  const screen = useRef<HTMLDivElement>(null)
  const term = useRef<Terminal | null>(null)
  /** `cut` lets go of the shell without a word, for when its end is our doing. */
  const line = useRef({ open: () => {}, cut: () => {} })
  const active = useDesktop((s) => s.activeId === win)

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

        let socket: WebSocket | null = null
        let id = ''
        let tries = 0
        let timer: ReturnType<typeof setTimeout> | undefined

        const open = () => {
          clearTimeout(timer)
          if (over || (socket && socket.readyState <= WebSocket.OPEN)) return
          id = windowId()
          const ws = new WebSocket(attachUrl(id, t.cols, t.rows))
          socket = ws
          let shown = false
          ws.addEventListener('open', () => {
            if (socket !== ws) return
            t.reset()
            t.loadAddon(new AttachAddon(ws))
          })
          // Open only means the server was reached; the first bytes are the shell.
          ws.addEventListener('message', () => {
            if (shown || socket !== ws) return
            shown = true
            tries = 0
            setNotice(null)
          })
          ws.addEventListener('close', ({ code, reason }) => {
            if (over || socket !== ws) return
            socket = null
            if (code === CLOSE.ended) setNotice({ text: 'The shell has ended.', button: 'New Shell' })
            else if (code === CLOSE.notAllowed) setNotice({ text: reason })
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
        line.current = { open, cut }

        t.attachCustomKeyEventHandler((e) => {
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
        if (useDesktop.getState().activeId === win) t.focus()
        tidy = () => {
          cut()
          clearTimeout(settle)
          sizes.disconnect()
          t.dispose()
          term.current = null
        }
      },
      () => setNotice({ text: 'The terminal could not be loaded. Close this window and open it again.' }),
    )
    return () => {
      over = true
      tidy()
    }
  }, [win])

  useEffect(() => {
    if (active && !notice) term.current?.focus()
  }, [active, notice])

  useEffect(() => {
    let over = false
    void containerApi.kept().then((k) => !over && setKeep(k))
    return () => {
      over = true
    }
  }, [])

  const choose = useCallback(async (minutes: number | null) => {
    try {
      await containerApi.keep(minutes)
      setKeep(minutes)
    } catch (e) {
      void useDesktop.getState().showAlert('warn', 'BeanContainer', (e as Error).message)
    }
  }, [])

  const ask = useCallback(async (what: keyof typeof ENDINGS) => {
    const { title, text, button, doing, call, done } = ENDINGS[what]
    const answer = await useDesktop.getState().showAlert(what === 'reset' ? 'stop' : 'warn', title, text, ['Cancel', button], 0)
    if (answer !== 1) return
    setNotice({ text: doing })
    line.current.cut()
    try {
      await containerApi[call]()
      if (done) setNotice(done)
      else line.current.open()
    } catch (e) {
      setNotice({ text: (e as Error).message, button: 'Try Again' })
    }
  }, [])

  return (
    <>
      <MenuBar
        menus={[
          {
            title: 'Container',
            items: [
              { label: 'Stop…', onSelect: () => void ask('stop') },
              { label: 'Restart…', onSelect: () => void ask('restart') },
              { label: 'Reset…', onSelect: () => void ask('reset') },
              { separator: true },
              { label: 'Close', shortcut: 'Alt+W', onSelect: () => void useDesktop.getState().requestClose(win) },
            ],
          },
          {
            title: 'Keep Running',
            items: keepChoices(keep).map((m) => ({
              label: keepLabel(m),
              checked: keep === m,
              disabled: keep === undefined,
              onSelect: () => void choose(m),
            })),
          },
          {
            title: 'Edit',
            items: [
              { label: 'Copy', shortcut: 'Ctrl+Shift+C', onSelect: () => term.current && void copy(term.current) },
              { label: 'Paste', shortcut: 'Ctrl+Shift+V', onSelect: () => term.current && void paste(term.current) },
              { label: 'Select All', onSelect: () => term.current?.selectAll() },
            ],
          },
        ]}
      />
      <div className="bc">
        <div className="bc-screen" ref={screen} />
        {notice && (
          <div className="bc-notice bevel-raised" role="status">
            <span>{notice.text}</span>
            {notice.button && (
              <Button
                onClick={() => {
                  setNotice({ text: 'Connecting to your container…' })
                  line.current.open()
                }}
              >
                {notice.button}
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  )
}

const cannot = (what: string, key: string) =>
  void useDesktop.getState().showAlert('info', 'BeanContainer', `This browser does not let a menu ${what}. Use ${key} instead.`)

async function copy(t: Terminal) {
  const text = t.getSelection()
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    cannot('copy', "the browser's own Copy")
  }
}

async function paste(t: Terminal) {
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
  setContainer({
    async erase() {
      listInApps(BEANCONTAINER, true)
      await containerApi.erase()
    },
  })
}
