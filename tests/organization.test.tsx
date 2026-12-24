import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react'
import '@/apps'
import { builtInApps, getApp, launchApp, registerApp, unregisterApp } from '@/apps/registry'
import { OPEN_POLICY, setPolicy } from '@/lib/policy'
import { ORGANIZATION, listInApps } from '@/pro/appListing'
import { installOrganization } from '@/pro/Organization'
import { PROPERTIES } from '@/pro/OrgParts'
import { describeEntry, resetOrg, useOrg, type OrgGroup, type OrgPolicy, type OrgUser } from '@/pro/org'
import { Desktop } from '@/shell/Desktop'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'

/**
 * The Organization window against a fake of the server's admin routes: what it
 * shows, what it sends, and what it leaves greyed for whom. That the server
 * refuses the rest is proserver/test/org.test.mjs.
 */

const ALL = ['directory.read', 'users.manage', 'groups.manage', 'policies.manage', 'roles.manage', 'audit.read']
const EVERYONE: OrgPolicy = {
  apps: ['tracker', 'com.example.crm'],
  allowInstall: false,
  allowFactoryReset: false,
  allowShutdown: false,
  allowContainer: false,
  sharedDrive: 'none',
  startup: null,
  priority: 100,
}

const person = (id: number, username: string, over: Partial<OrgUser> = {}): OrgUser => ({
  id,
  provider: 'local',
  subject: String(id),
  username,
  displayName: username[0].toUpperCase() + username.slice(1),
  email: null,
  disabled: false,
  createdAt: '2026-01-01T00:00:00Z',
  lastLogin: null,
  sessions: 0,
  roles: [],
  groups: [],
  account: { failures: 0, locked: false },
  ...over,
})
const team = (id: number, name: string, over: Partial<OrgGroup> = {}): OrgGroup => ({
  id,
  name,
  description: '',
  members: 0,
  roles: [],
  policy: null,
  ...over,
})

let users: OrgUser[]
let groups: OrgGroup[]
let everyone: OrgPolicy
let sent: { call: string; body?: unknown }[]
let refuse: string | null

function answer(path: string): unknown {
  if (path === '/users') return { self: 1, users }
  if (path === '/groups') return { groups }
  if (path === '/policy') return { policy: everyone }
  if (path === '/roles') {
    return {
      roles: [
        { id: 'administrator', name: 'Administrator', description: 'Everything.', capabilities: ALL, builtIn: true },
        { id: 'auditor', name: 'Auditor', description: 'Looks.', capabilities: ['directory.read'], builtIn: true },
      ],
    }
  }
  if (path === '/providers') {
    return {
      containers: true,
      providers: [
        { id: 'local', kind: 'local', label: 'Password', domains: [], requireGroups: [], minPassword: 10, maxAttempts: 5, lockMinutes: 15 },
        { id: 'okta', kind: 'oidc', label: 'Okta', domains: ['example.com'], requireGroups: [], issuer: 'https://id.example.com' },
      ],
    }
  }
  if (path.startsWith('/audit')) {
    const entry = { at: '2026-01-02T00:00:00Z', actor: 'ada', detail: null }
    if (path.endsWith('before=9')) return { entries: [{ ...entry, id: 4, action: 'group.create', target: 'Design' }] }
    return { entries: path.includes('before') ? [] : [{ ...entry, id: 9, action: 'user.disable', target: 'okta:bob' }] }
  }
  if (path.endsWith('/effective')) {
    return {
      policy: { ...EVERYONE, apps: ['com.example.crm', 'draw', 'organization'], allowContainer: true },
      capabilities: [],
      unrestricted: false,
      from: {
        everyApp: [], apps: { 'com.example.crm': [null], draw: ['Design'] }, allowInstall: [], allowFactoryReset: [],
        allowShutdown: [], allowContainer: ['Design'], sharedRead: [], sharedWrite: [], startup: [],
      },
    }
  }
  return null
}

const as = (capabilities: string[]) =>
  setPolicy({ ...OPEN_POLICY, deny: ['claude'], user: { name: 'ada', displayName: 'Ada', groups: [], admin: false, capabilities } })

beforeEach(() => {
  users = [
    person(1, 'ada', { roles: ['administrator'] }),
    person(2, 'bob', { provider: 'okta', account: null, groups: [{ id: 11, name: 'Staff', sources: ['idp'], roles: [] }] }),
    person(3, 'cy', { sessions: 2 }),
  ]
  groups = [team(10, 'Design'), team(11, 'Staff', { members: 1 })]
  everyone = EVERYONE
  sent = []
  refuse = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = String(url).replace('/api/pro/admin', '')
      if ((init.method ?? 'GET') === 'GET') return Response.json(answer(path))
      sent.push({ call: `${init.method} ${path}`, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
      return refuse ? Response.json({ error: refuse }, { status: 409 }) : Response.json({ id: 3, ok: true })
    }),
  )
  as(ALL)
  resetOrg()
  installOrganization()
})
afterEach(() => {
  unregisterApp(ORGANIZATION.id)
  unregisterApp(PROPERTIES)
  setPolicy(OPEN_POLICY)
  vi.unstubAllGlobals()
})

const windowOf = (title: RegExp) =>
  [...document.querySelectorAll<HTMLElement>('.b-window')].find((w) => title.test(w.querySelector('.b-window-title')?.textContent ?? ''))!
const button = (name: string | RegExp, inside: HTMLElement) => within(inside).getByRole('button', { name }) as HTMLButtonElement
const alertButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.b-alert-buttons .b-button')].find((b) => b.textContent === label)!
const rowOf = (text: string, inside: HTMLElement) =>
  within(inside).getAllByRole('row').find((r) => r.textContent?.includes(text))!
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.b-menu-item')].find((n) => n.textContent === label)!

async function open(): Promise<HTMLElement> {
  render(<Desktop />)
  act(() => void launchApp(ORGANIZATION.id))
  await waitFor(() => expect(windowOf(/^Organization$/).textContent).toContain('Bob'))
  return windowOf(/^Organization$/)
}
async function properties(row: string, title: RegExp): Promise<HTMLElement> {
  fireEvent.doubleClick(rowOf(row, windowOf(/^Organization$/)))
  await waitFor(() => expect(windowOf(title)).toBeTruthy())
  return windowOf(title)
}
const tab = (name: string, inside: HTMLElement) => fireEvent.click(within(inside).getByRole('tab', { name }))
const box = (name: string | RegExp, inside: HTMLElement) => within(inside).getByRole('checkbox', { name }) as HTMLInputElement

describe('the app list a policy is written from', () => {
  it('names an app the user\'s own policy leaves out, and never a denied or hidden one', () => {
    setPolicy({ ...OPEN_POLICY, apps: ['tracker'], deny: ['no-one'] })
    const app = { component: () => null, icon: () => null, defaultW: 100, defaultH: 100, minW: 50, minH: 50 }
    registerApp({ ...app, id: 'left-out', name: 'Left Out' })
    registerApp({ ...app, id: 'no-one', name: 'No One' })
    registerApp({ ...app, id: 'helper', name: 'Helper', hidden: true })
    const ids = builtInApps().map((a) => a.id)
    expect(getApp('left-out')).toBeUndefined()
    expect(ids).toContain('left-out')
    expect(ids).not.toContain('no-one')
    expect(ids).not.toContain('helper')
  })

  it('takes the app out of /boot/apps for someone without a role', () => {
    expect(useFs.getState().nodes[ORGANIZATION.path]?.appId).toBe('organization')
    listInApps(ORGANIZATION, false)
    expect(useFs.getState().nodes[ORGANIZATION.path]).toBeUndefined()
  })
})

describe('the directory', () => {
  it('lists users, by provider too, and searches them', async () => {
    const win = await open()
    expect(within(win).getAllByRole('row')).toHaveLength(4)
    fireEvent.click(button('okta', win))
    expect(within(win).getAllByRole('row')).toHaveLength(2)
    fireEvent.click(button('Users', win))
    fireEvent.change(within(win).getByLabelText('Search'), { target: { value: 'staff' } })
    expect(within(win).getAllByRole('row')).toHaveLength(2)
    expect(rowOf('Bob', win)).toBeTruthy()
  })

  it('sorts by a heading, and back', async () => {
    const win = await open()
    const names = () => within(win).getAllByRole('row').slice(1).map((r) => r.firstElementChild?.textContent)
    expect(names()).toEqual(['Ada', 'Bob', 'Cy'])
    fireEvent.click(button(/^Name/, win))
    expect(names()).toEqual(['Cy', 'Bob', 'Ada'])
  })

  it('disables the user that was right-clicked, not the one selected', async () => {
    const win = await open()
    fireEvent.click(rowOf('Cy', win))
    fireEvent.contextMenu(rowOf('Bob', win))
    fireEvent.click(menuItem('Disable…'))
    await waitFor(() => expect(alertButton('Disable')).toBeTruthy())
    expect(sent).toEqual([])
    fireEvent.click(alertButton('Disable'))
    await waitFor(() => expect(sent).toEqual([{ call: 'PATCH /users/2', body: { disabled: true } }]))
  })

  it('never offers to disable or delete yourself', async () => {
    const win = await open()
    fireEvent.contextMenu(rowOf('Ada', win))
    expect(menuItem('Disable…').disabled).toBe(true)
    expect(menuItem('Delete…').disabled).toBe(true)
  })

  it('makes an account, holding on to what was typed when the server says no', async () => {
    const win = await open()
    fireEvent.click(button('New User…', win))
    const sheet = within(win).getByRole('dialog')
    const type = (label: RegExp, value: string) => fireEvent.change(within(sheet).getByLabelText(label), { target: { value } })
    type(/Login name/, 'dee')
    type(/^Password \(/, 'long enough 1')
    type(/Password again/, 'something else')
    fireEvent.click(button('Add User', sheet))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toMatch(/not the same/))
    expect(sent).toEqual([])
    type(/Password again/, 'long enough 1')
    fireEvent.click(box('Design', sheet))
    refuse = 'That name is taken.'
    fireEvent.click(button('Add User', sheet))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('That name is taken.'))
    refuse = null
    fireEvent.click(button('Add User', sheet))
    await waitFor(() => expect(within(win).queryByRole('dialog')).toBeNull())
    expect(sent.at(-1)).toEqual({
      call: 'POST /users',
      body: { provider: 'local', username: 'dee', displayName: '', password: 'long enough 1', groups: [10] },
    })
  })

  it('shows the log only to those who may read it', async () => {
    const win = await open()
    fireEvent.click(button('Log', win))
    await waitFor(() => expect(rowOf('Disabled user', win).textContent).toContain('okta:bob'))
    fireEvent.click(button('Show Older', win))
    await waitFor(() => expect(rowOf('Made group', win)).toBeTruthy())
    fireEvent.click(button('Show Older', win))
    await waitFor(() => expect(button('Show Older', win).disabled).toBe(true))
    // And it stays: nothing it did may start the list over.
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))))
    expect(within(win).getAllByRole('row')).toHaveLength(3)
    expect(button('Show Older', win).disabled).toBe(true)
  })
})

describe('someone with less than every capability', () => {
  it('sees an Administrator but cannot touch them, nor hand out roles', async () => {
    as(['directory.read', 'users.manage', 'groups.manage'])
    const win = await open()
    expect(within(win).queryByRole('button', { name: 'Log' })).toBeNull()
    fireEvent.contextMenu(rowOf('Ada', win))
    expect(menuItem('Set Password…').disabled).toBe(true)
    fireEvent.contextMenu(rowOf('Cy', win))
    expect(menuItem('Set Password…').disabled).toBe(false)
    const cy = await properties('Cy', /^Cy$/)
    tab('Roles', cy)
    expect(box('Administrator', cy).disabled).toBe(true)
  })
})

describe('properties', () => {
  it('opens one window for each subject', async () => {
    await open()
    await properties('Cy', /^Cy$/)
    const count = Object.keys(useDesktop.getState().windows).length
    await properties('Cy', /^Cy$/)
    expect(Object.keys(useDesktop.getState().windows)).toHaveLength(count)
  })

  it('locks a membership the identity provider gave, and gives others', async () => {
    await open()
    const bob = await properties('Bob', /^Bob$/)
    tab('Member Of', bob)
    expect(box('Staff', bob).checked).toBe(true)
    expect(box('Staff', bob).disabled).toBe(true)
    expect(rowOf('Staff', bob).textContent).toContain('okta')
    fireEvent.click(box('Design', bob))
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /groups/10/members/2' }]))
  })

  it('says which group each permission comes from', async () => {
    await open()
    const cy = await properties('Cy', /^Cy$/)
    tab('Effective Policy', cy)
    await waitFor(() => expect(rowOf('Draw', cy).textContent).toContain('Design'))
    expect(rowOf('com.example.crm', cy).textContent).toContain('Everyone')
    expect(rowOf('Organization', cy).textContent).toContain('Their role')
    expect(rowOf('BeanContainer', cy).textContent).toContain('Design')
  })

  it('gives a group a policy, which starts by adding nothing', async () => {
    const win = await open()
    fireEvent.click(button('Groups', win))
    const design = await properties('Design', /^Design$/)
    tab('Policy', design)
    fireEvent.click(button('Add a Policy', design))
    fireEvent.click(box('Draw', design))
    fireEvent.click(box(/^Use BeanContainer/, design))
    expect(within(design).queryByRole('checkbox', { name: 'Claude' })).toBeNull()
    fireEvent.click(button('Save', design))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({ call: 'PUT /groups/10/policy', body: { apps: ['draw'], allowContainer: true, allowInstall: false, startup: null } })
  })
})

describe('everyone\'s policy', () => {
  const openEveryone = async () => {
    const win = await open()
    fireEvent.click(button(/^Everyone/, win))
    await waitFor(() => expect(windowOf(/^Everyone$/)).toBeTruthy())
    return windowOf(/^Everyone$/)
  }

  it('keeps the ids it does not know', async () => {
    const win = await openEveryone()
    expect((within(win).getByLabelText(/Installed packages/) as HTMLInputElement).value).toBe('com.example.crm')
    fireEvent.click(box('Pulse', win))
    fireEvent.click(button('Save', win))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect([...(sent[0].body as OrgPolicy).apps!].sort()).toEqual(['com.example.crm', 'pulse', 'tracker'])
  })

  it('shows the ids someone else has saved, not those it opened with', async () => {
    const win = await openEveryone()
    everyone = { ...EVERYONE, apps: ['tracker', 'com.example.other'] }
    await act(() => useOrg.getState().load())
    expect((within(win).getByLabelText(/Installed packages/) as HTMLInputElement).value).toBe('com.example.other')
  })

  it('asks before closing over an unsaved change', async () => {
    const win = await openEveryone()
    fireEvent.click(box('Every app', win))
    await waitFor(() => expect(windowOf(/^Everyone \*$/)).toBeTruthy())
    fireEvent.click(button('Close', win))
    await waitFor(() => expect(alertButton('Cancel')).toBeTruthy())
    fireEvent.click(alertButton('Cancel'))
    await waitFor(() => expect(alertButton('Cancel')).toBeUndefined())
    expect(windowOf(/^Everyone \*$/)).toBeTruthy()
    fireEvent.click(button('Close', win))
    await waitFor(() => expect(alertButton('Save')).toBeTruthy())
    fireEvent.click(alertButton('Save'))
    await waitFor(() => expect(windowOf(/^Everyone/)).toBeUndefined())
    expect(sent[0]).toMatchObject({ call: 'PUT /policy', body: { apps: null } })
  })

  it('does not quietly replace what someone else saved meanwhile', async () => {
    const win = await openEveryone()
    fireEvent.click(box('Pulse', win))
    everyone = { ...EVERYONE, allowShutdown: true }
    fireEvent.click(button('Save', win))
    await waitFor(() => expect(alertButton('Save Mine')).toBeTruthy())
    fireEvent.click(alertButton('Cancel'))
    await act(async () => {})
    expect(sent).toEqual([])
  })
})

it('puts a policy change in the log in words', () => {
  expect(
    describeEntry({ id: 1, at: '', actor: '', action: 'policy.set', target: '', detail: { ...EVERYONE, allowContainer: true, sharedDrive: 'read' } }),
  ).toBe('apps: tracker, com.example.crm; BeanContainer; shared drive: read')
})
