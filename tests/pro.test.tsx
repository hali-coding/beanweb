import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import '@/apps' // side-effect: registers every app
import { getApp, registerApp, unregisterApp, type AppDef } from '@/apps/registry'
import { Desktop } from '@/shell/Desktop'
import { useCloseGuard } from '@/lib/closeGuards'
import { kv, memoryBackend, setStorageBackend, writePendingNow } from '@/lib/storage'
import { OPEN_POLICY, appAllowed, getPolicy, setPolicy, type Policy } from '@/lib/policy'
import { setSignOutHandler } from '@/lib/session'
import { launchStartupApps } from '@/lib/startup'
import { installPackage } from '@/lib/packages/install'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'
import { navigation, parseSession, writeState, type WriteResult } from '@/pro/api'
import { serverBackend } from '@/pro/serverBackend'
import { Login } from '@/pro/Login'

/**
 * The Pro edition's client half, tested the way the rest of the suite tests
 * the desktop: its modules imported directly. The suite runs in the desktop
 * mode, so nothing here depends on the edition flag -- only on the seams
 * (`lib/storage`, `lib/policy`, `lib/session`) that both editions share.
 */

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const $$ = <T extends Element = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)]
const state = () => useDesktop.getState()
const menuItem = (label: string) =>
  $$<HTMLButtonElement>('.b-menu-item').find((n) => n.textContent?.trim() === label)
const alertButton = (label: string) =>
  $$<HTMLButtonElement>('.b-alert-buttons .b-button').find((b) => b.textContent === label)!

const policy = (patch: Partial<Policy>): Policy => ({ ...OPEN_POLICY, ...patch })

/* --- the storage seam ----------------------------------------------------- */

describe('storage seam', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends the disk through whichever backend is installed', () => {
    const mem = memoryBackend()
    setStorageBackend(mem)
    useFs.getState().write('/boot/home/note.txt', 'hello')
    expect(mem.get('beanweb.fs.v1')).toBeNull() // still debounced
    vi.advanceTimersByTime(300)
    const disk = JSON.parse(mem.get('beanweb.fs.v1')!)
    expect(disk['/boot/home/note.txt'].content).toBe('hello')
    expect(localStorage.getItem('beanweb.fs.v1')).toBeNull()
  })

  it('hands a store\'s debounced write over at once, so an unload can see it', () => {
    const b = serverBackend({}, { write: vi.fn(async () => ({ ok: true, version: 1 }) as const) })
    setStorageBackend(b)
    useFs.getState().write('/boot/home/last-second.txt', 'typed just before closing')
    expect(b.dirty()).toBe(false) // still in the store's own timer
    void writePendingNow()
    expect(b.dirty()).toBe(true)
  })

  it('flush writes what a store is still holding in its debounce', async () => {
    const mem = memoryBackend()
    setStorageBackend(mem)
    useFs.getState().write('/boot/home/late.txt', 'just in time')
    await kv.flush()
    expect(JSON.parse(mem.get('beanweb.fs.v1')!)['/boot/home/late.txt'].content).toBe('just in time')
  })
})

/* --- the server backend --------------------------------------------------- */

describe('server backend', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const ok = (version: number): WriteResult => ({ ok: true, version })

  it('reads what it was hydrated with, synchronously', () => {
    const b = serverBackend({ a: { value: 'one', version: 3 } }, { write: vi.fn() })
    expect(b.get('a')).toBe('one')
    expect(b.get('b')).toBeNull()
  })

  it('coalesces a burst into one write carrying the version it last saw', async () => {
    const write = vi.fn(async () => ok(4))
    const b = serverBackend({ a: { value: 'one', version: 3 } }, { write })
    b.set('a', 'two')
    b.set('a', 'three')
    await vi.advanceTimersByTimeAsync(300)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('a', 'three', 3)

    b.set('a', 'four')
    await vi.advanceTimersByTimeAsync(300)
    expect(write).toHaveBeenLastCalledWith('a', 'four', 4)
  })

  it('writes a new record against version 0 and a removal as null', async () => {
    const write = vi.fn(async () => ok(1))
    const b = serverBackend({ gone: { value: 'x', version: 2 } }, { write })
    b.set('fresh', 'v')
    b.remove('gone')
    await b.flush()
    expect(write).toHaveBeenCalledWith('fresh', 'v', 0)
    expect(write).toHaveBeenCalledWith('gone', null, 2)
  })

  it('stops writing a record that lost a race, says so once, and fails the flush', async () => {
    const write = vi.fn(async (): Promise<WriteResult> => ({ ok: false, conflict: true }))
    const onConflict = vi.fn()
    const b = serverBackend({ a: { value: 'one', version: 1 } }, { write, onConflict })
    b.set('a', 'mine')
    await vi.advanceTimersByTimeAsync(300)
    expect(onConflict).toHaveBeenCalledWith('a')

    b.set('a', 'mine again')
    await expect(b.flush()).rejects.toThrow(/another session/)
    expect(write).toHaveBeenCalledTimes(1)
    // The page keeps the edit in memory: nothing is thrown away under the user.
    expect(b.get('a')).toBe('mine again')
  })

  it('keeps a failed write, retries it, and refuses to flush until it lands', async () => {
    let up = false
    const write = vi.fn(
      async (): Promise<WriteResult> =>
        up ? ok(2) : { ok: false, conflict: false, permanent: false, status: 0, message: 'offline' },
    )
    const b = serverBackend({}, { write, retryMs: 1000 })
    b.set('a', 'v')
    await vi.advanceTimersByTimeAsync(300)
    expect(b.dirty()).toBe(true)
    await expect(b.flush()).rejects.toThrow(/could not be saved/)

    up = true
    await vi.advanceTimersByTimeAsync(1100)
    expect(b.dirty()).toBe(false)
    await expect(b.flush()).resolves.toBeUndefined()
  })

  it('gives up on a refusal that cannot change, says so once, and fails the flush', async () => {
    const write = vi.fn(
      async (): Promise<WriteResult> => ({
        ok: false,
        conflict: false,
        permanent: true,
        status: 401,
        message: 'Your session has ended.',
      }),
    )
    const onError = vi.fn()
    const b = serverBackend({}, { write, onError, retryMs: 100 })
    b.set('a', 'v')
    await vi.advanceTimersByTimeAsync(300)
    b.set('a', 'v2')
    await vi.advanceTimersByTimeAsync(5000)
    expect(write).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith('a', 'Your session has ended.', true)
    await expect(b.flush()).rejects.toThrow('Your session has ended.')
  })

  it('treats a write that throws like any other failure', async () => {
    const write = vi.fn(async (): Promise<WriteResult> => {
      throw new Error('boom')
    })
    const onError = vi.fn()
    const b = serverBackend({}, { write, onError })
    b.set('a', 'v')
    await expect(b.flush()).rejects.toThrow()
    expect(onError).toHaveBeenCalled()
  })
})

describe('writeState', () => {
  afterEach(() => vi.unstubAllGlobals())
  const answer = (status: number, body = '{}') =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })))

  it('sends the version it last saw, and reads back the new one', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"version":8}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    expect(await writeState('beanweb.fs.v1', 'x', 7)).toEqual({ ok: true, version: 8 })
    const init = fetch.mock.calls[0][1]!
    expect(init.method).toBe('PUT')
    expect((init.headers as Record<string, string>)['If-Match']).toBe('7')
  })

  it('tells a refusal for good from one worth retrying', async () => {
    answer(409)
    expect(await writeState('k', 'x', 1)).toEqual({ ok: false, conflict: true })
    for (const status of [400, 401, 403, 413]) {
      answer(status)
      expect(await writeState('k', 'x', 1)).toMatchObject({ ok: false, permanent: true, status })
    }
    answer(503)
    expect(await writeState('k', 'x', 1)).toMatchObject({ ok: false, permanent: false, status: 503 })
  })
})

/* --- the session the server sends ---------------------------------------- */

describe('parseSession', () => {
  it('reads a session and never lets a policy offer Claude', () => {
    const s = parseSession({
      user: { name: 'ada', displayName: 'Ada L', groups: ['staff', 7], admin: true, capabilities: ['audit.read', 7] },
      policy: { apps: '*', allowInstall: true, allowShutdown: true, allowFactoryReset: false, startup: ['draw'] },
    })!
    expect(s.user).toEqual({ name: 'ada', displayName: 'Ada L', groups: ['staff'], admin: true, capabilities: ['audit.read'] })
    expect(s.policy.apps).toBe('*')
    expect(s.policy.deny).toContain('claude')
    expect(s.policy.startup).toEqual(['draw'])
    expect(s.policy.persist).toBe(true)
  })

  it('reads anything malformed as the restrictive answer', () => {
    const s = parseSession({ user: { name: 'kiosk' }, policy: { apps: 'all', allowInstall: 'yes' } })!
    expect(s.policy.apps).toEqual([])
    expect(s.policy.allowInstall).toBe(false)
    expect(s.policy.allowShutdown).toBe(false)
    expect(s.user.admin).toBe(false)
    expect(parseSession({ user: {} })).toBeNull()
    expect(parseSession('nope')).toBeNull()
  })
})

/* --- the policy, as the desktop shows it --------------------------------- */

describe('policy', () => {
  const dummy = (id: string, hidden = false): AppDef => ({
    id,
    name: id,
    component: () => null,
    icon: () => null,
    defaultW: 100,
    defaultH: 100,
    hidden,
  })

  it('keeps an app it leaves out from ever registering', () => {
    setPolicy(policy({ apps: ['allowed-app'] }))
    registerApp(dummy('allowed-app'))
    registerApp(dummy('refused-app'))
    registerApp(dummy('helper-app', true))
    expect(getApp('allowed-app')).toBeTruthy()
    expect(getApp('refused-app')).toBeUndefined()
    // Hidden helpers (the BASIC screen, About) follow the app that opens them.
    expect(getApp('helper-app')).toBeTruthy()
    for (const id of ['allowed-app', 'helper-app']) unregisterApp(id)
  })

  it('denies an app even when the list allows everything', () => {
    setPolicy(policy({ deny: ['claude'] }))
    expect(appAllowed('claude')).toBe(false)
    expect(appAllowed('claude', true)).toBe(false)
    expect(appAllowed('draw')).toBe(true)
  })

  it('leaves an unregistered app off the desktop column, the Be menu and Tracker', async () => {
    const terminal = getApp('terminal')!
    unregisterApp('terminal')
    try {
      vi.useFakeTimers()
      render(<Desktop />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect($$('.b-desktop-icon').map((n) => n.textContent)).not.toContain('Terminal')

      act(() => {
        fireEvent.pointerDown($('.b-deskbar-logo')!, { button: 0 })
      })
      expect(menuItem('Terminal')).toBeUndefined()
      expect(menuItem('StyledEdit')).toBeTruthy()

      // Tracker on /boot/apps lists stubs only for apps that exist.
      act(() => {
        useDesktop.getState().openWindow({ appId: 'tracker', title: 'apps', args: { path: '/boot/apps' } })
      })
      const names = $$('.tracker-icon-label').map((n) => n.textContent ?? '')
      expect(names.some((n) => n.includes('StyledEdit'))).toBe(true)
      expect(names.some((n) => n.includes('Terminal'))).toBe(false)
    } finally {
      vi.useRealTimers()
      registerApp(terminal)
    }
  })

  it('takes Restart and Shut Down away, and offers Log Out by name', async () => {
    setPolicy(policy({ allowShutdown: false, user: { name: 'ada', displayName: 'Ada', groups: [], admin: false, capabilities: [] } }))
    setSignOutHandler(async () => undefined)
    vi.useFakeTimers()
    try {
      render(<Desktop />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      act(() => {
        fireEvent.pointerDown($('.b-deskbar-logo')!, { button: 0 })
      })
      const labels = $$('.b-menu-item').map((n) => n.textContent?.trim())
      expect(labels).not.toContain('Restart')
      expect(labels).not.toContain('Shut Down')
      expect(labels[labels.length - 1]).toBe('Log Out Ada…')
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the startup list it fixes instead of the user\'s own', () => {
    setPolicy(policy({ startup: ['pulse'] }))
    launchStartupApps()
    expect(Object.values(state().windows).map((w) => w.appId)).toEqual(['pulse'])
  })

  it('refuses to install when installs are off, before asking anything', async () => {
    setPolicy(policy({ allowInstall: false }))
    const done = installPackage(new Uint8Array([1, 2, 3]), 'upload')
    await act(async () => {
      await Promise.resolve()
    })
    expect(state().alerts[0].text).toMatch(/turned off for your account/)
    act(() => state().dismissAlert(state().alerts[0].id, 0))
    expect((await done).error).toMatch(/turned off/)
  })

  it('whoami names the signed-in user', () => {
    setPolicy(policy({ user: { name: 'grace', displayName: 'Grace', groups: [], admin: false, capabilities: [] } }))
    expect(getPolicy().user?.name).toBe('grace')
  })
})

/* --- Log Out -------------------------------------------------------------- */

describe('Log Out', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  function Stubborn({ windowId }: { windowId: string }) {
    useCloseGuard(windowId, () => false)
    return null
  }

  const logOut = async () => {
    render(<Desktop />)
    await advance(0)
    act(() => {
      fireEvent.pointerDown($('.b-deskbar-logo')!, { button: 0 })
    })
    act(() => {
      fireEvent.click(menuItem('Log Out…')!)
    })
    await advance(0)
    act(() => {
      fireEvent.click(alertButton('Log Out'))
    })
    await advance(0)
  }

  it('quits every window, saves, then ends the session', async () => {
    const mem = memoryBackend()
    setStorageBackend(mem)
    const order: string[] = []
    const flush = mem.flush
    mem.flush = async () => {
      order.push('flush')
      await flush()
    }
    const handler = vi.fn(async () => {
      order.push('signout')
    })
    setSignOutHandler(handler)

    await logOut()
    expect($('.b-shutdown .b-window-title')?.textContent).toBe('Logging Out')
    await advance(2000)

    expect(state().order).toHaveLength(0)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['flush', 'signout'])
  })

  it('is abandoned, signed in, when a window refuses to quit', async () => {
    const handler = vi.fn(async () => undefined)
    setSignOutHandler(handler)
    const stubborn: AppDef = {
      id: 'stubborn',
      name: 'Stubborn',
      component: Stubborn,
      icon: () => null,
      defaultW: 100,
      defaultH: 100,
    }
    registerApp(stubborn)
    try {
      await logOut()
      act(() => {
        state().openWindow({ appId: 'stubborn', title: 'Stubborn' })
      })
      await advance(2000)
      expect(handler).not.toHaveBeenCalled()
      expect(state().shutdown).toBeNull()
    } finally {
      unregisterApp('stubborn')
    }
  })

  const unsaveable = () => {
    const mem = memoryBackend()
    mem.flush = async () => {
      throw new Error('Your latest changes could not be saved to the server.')
    }
    setStorageBackend(mem)
    const handler = vi.fn(async () => undefined)
    setSignOutHandler(handler)
    return handler
  }

  it('asks before leaving unsaved changes, and staying boots the desktop again', async () => {
    const handler = unsaveable()
    await logOut()
    await advance(2000)

    expect(state().alerts.at(-1)?.text).toMatch(/could not be saved[\s\S]*Log out anyway/)
    act(() => {
      fireEvent.click(alertButton('Stay Logged In'))
    })
    await advance(500)

    expect(handler).not.toHaveBeenCalled()
    expect($('.b-shutdown')).toBeNull()
    // Booted back onto the desktop, as a refused restart does.
    expect(state().order.length).toBeGreaterThan(0)
  })

  it('logs out anyway when asked to, on a machine someone is leaving', async () => {
    const handler = unsaveable()
    await logOut()
    await advance(2000)
    act(() => {
      fireEvent.click(alertButton('Log Out Anyway'))
    })
    await advance(500)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('says you are still logged in when the session could not be ended', async () => {
    setSignOutHandler(async () => {
      throw new Error('The BeanWeb server could not be reached.')
    })
    await logOut()
    await advance(2000)
    expect(state().alerts.at(-1)?.text).toMatch(/still logged in[\s\S]*could not be reached/)
    expect($('.b-shutdown')).toBeNull()
  })
})

/* --- the login screen ----------------------------------------------------- */

describe('Login', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  /** The server, by route: the provider list, and where a name signs in. */
  const stubServer = (providers: unknown[], discover: (name: string) => unknown = () => providers[0]) => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/auth/providers')) return new Response(JSON.stringify({ providers }), { status: 200 })
      if (url.endsWith('/auth/discover')) {
        const { username } = JSON.parse(String(init?.body)) as { username: string }
        return new Response(JSON.stringify({ provider: discover(username) }), { status: 200 })
      }
      if (url.endsWith('/auth/local/login')) {
        const { password } = JSON.parse(String(init?.body)) as { password: string }
        return password === 'right'
          ? new Response('{"ok":true}', { status: 200 })
          : new Response('{"error":"That name and password did not match."}', { status: 401 })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)
    return fetch
  }
  const stubProviders = (providers: unknown[]) => stubServer(providers)

  const OKTA = { id: 'okta', kind: 'redirect', label: 'Log in with Okta' }
  const LOCAL = { id: 'local', kind: 'credentials', label: 'Log In' }
  const KIOSK = { id: 'kiosk', kind: 'auto', label: 'Continue as Guest' }

  const typeName = async (name: string) => {
    const field = await screen.findByLabelText(/^Name/)
    fireEvent.change(field, { target: { value: name } })
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Log In' }))
    })
  }

  it('asks for a name first, with a guest beside it, and nothing else', async () => {
    stubServer([OKTA, KIOSK, LOCAL, { id: 'weird', kind: 'telepathy', label: 'Think hard' }])
    render(<Login />)
    expect(await screen.findByLabelText('Name or email')).toBeTruthy()
    expect(screen.getByText('Continue as Guest')).toBeTruthy()
    expect(screen.queryByText('Log in with Okta')).toBeNull()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByText('Think hard')).toBeNull()
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a local name gets a password box; Back and Escape return with the name kept', async () => {
    stubServer([OKTA, LOCAL], (name) => (name === 'ada' ? LOCAL : OKTA))
    render(<Login />)
    await typeName('ada')

    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.getByText('ada')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Not you?' }))
    expect(((await screen.findByLabelText('Name or email')) as HTMLInputElement).value).toBe('ada')

    await typeName('ada')
    const password = await screen.findByLabelText('Password')
    fireEvent.keyDown(password, { key: 'Escape' })
    expect(await screen.findByLabelText('Name or email')).toBeTruthy()

    await typeName('ada')
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'wrong' } })
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Log in as ada' }))
    })
    expect((await screen.findByRole('alert')).textContent).toMatch(/did not match/)
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('')
  })

  it('cannot go back to another name while a password is being checked', async () => {
    // Going back does not cancel the request; a late success would sign in
    // as the name just walked away from. So every way back waits for it.
    let answer!: (r: Response) => void
    const fetch = stubServer([LOCAL])
    const base = fetch.getMockImplementation()!
    fetch.mockImplementation(async (url: string, init?: RequestInit) =>
      url.endsWith('/auth/local/login') ? new Promise<Response>((r) => (answer = r)) : base(url, init),
    )
    render(<Login />)
    await typeName('ada')
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'right' } })
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Log in as ada' }))
    })

    const notYou = screen.getByRole('button', { name: 'Not you?' }) as HTMLButtonElement
    expect(notYou.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(notYou)
    fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Escape' })
    expect(screen.getByLabelText('Password')).toBeTruthy() // still on the second step

    await act(async () => {
      answer(new Response('{"error":"That name and password did not match."}', { status: 401 }))
    })
    expect(((await screen.findByRole('button', { name: 'Not you?' })) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Escape' })
    expect(await screen.findByLabelText('Name')).toBeTruthy()
  })

  it('an SSO name goes straight to the identity provider, name and all', async () => {
    stubServer([OKTA, LOCAL], () => OKTA)
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => undefined)
    render(<Login />)
    await typeName('ada@example.com')
    expect(await screen.findByText('Taking you to Okta…')).toBeTruthy()
    expect(assign).toHaveBeenCalledWith('/api/pro/auth/okta/login?login_hint=ada%40example.com')
    assign.mockRestore()
  })

  const offset = (el: HTMLElement) => {
    const m = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(el.style.transform)
    return m ? [Number(m[1]), Number(m[2])] : [0, 0]
  }

  it('moves by its tab, and only by its tab or border', async () => {
    stubServer([LOCAL])
    render(<Login />)
    await screen.findByLabelText('Name')
    const win = document.querySelector('.pro-login-window') as HTMLElement
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0)
      return 0
    })
    const drag = (from: Element, dx: number, dy: number) => {
      fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
      fireEvent.pointerMove(win, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy })
      fireEvent.pointerUp(win, { pointerId: 1 })
    }
    drag(screen.getByLabelText('Name'), 50, 50)
    expect(offset(win)).toEqual([0, 0])
    drag(win.querySelector('.b-window-tab')!, 200, 30)
    // The offset, not the spelling: jsdom 31 normalises a bare 0 to 0px and
    // 29 did not, which is how this assertion first broke in CI.
    expect(offset(win)).toEqual([200, 30])
    raf.mockRestore()
  })

  it('shows a failed sign-in once and takes it off the address', async () => {
    stubProviders([{ id: 'okta', kind: 'redirect', label: 'Log in with Okta' }])
    window.history.replaceState(null, '', '/?login_error=Not+in+an+allowed+group')
    render(<Login />)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Not in an allowed group')
    expect(window.location.search).toBe('')
  })

  it('says so when the server cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network')
      }),
    )
    render(<Login />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be reached/)
  })
})

