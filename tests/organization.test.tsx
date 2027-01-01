import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react'
import '@/apps'
import { builtInApps, getApp, launchApp, registerApp, unregisterApp } from '@/apps/registry'
import { OPEN_POLICY, setPolicy } from '@/lib/policy'
import { ORGANIZATION, listInApps } from '@/pro/appListing'
import { installOrganization } from '@/pro/Organization'
import { PROPERTIES } from '@/pro/OrgParts'
import { describeEntry, resetOrg, useOrg, type OrgContainers, type OrgDrive, type PersonalDrive, type OrgGroup, type OrgPolicy, type OrgUser, type Settings } from '@/pro/org'
import { Desktop } from '@/shell/Desktop'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'

/**
 * The Organization window against a fake of the server's admin routes: what it
 * shows, what it sends, and what it leaves greyed for whom. That the server
 * refuses the rest is proserver/test/org.test.mjs.
 */

const ALL = ['containers.manage', 'directory.read', 'users.manage', 'groups.manage', 'policies.manage', 'roles.manage', 'audit.read', 'drives.manage']
const EVERYONE: Settings = {
  apps: ['tracker', 'com.example.crm'],
  allowInstall: false,
  allowFactoryReset: false,
  allowShutdown: false,
  sharedDrive: 'none',
  allowOwnDrives: false,
  startup: 'own',
}
const rule = (id: number, name: string, over: Partial<OrgPolicy> = {}): OrgPolicy => ({
  id,
  name,
  description: '',
  everyone: false,
  settings: {},
  groups: [],
  ...over,
})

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
  ...over,
})

let users: OrgUser[]
let groups: OrgGroup[]
let everyone: Settings
let policies: OrgPolicy[]
let sent: { call: string; body?: unknown }[]
let refuse: string | null
let shells: OrgContainers
let hasShells: boolean
let drives: (OrgDrive | PersonalDrive)[]

function answer(path: string): unknown {
  if (path === '/users') return { self: 1, users }
  if (path === '/groups') return { groups }
  if (path === '/policies') return { policies: [rule(50, 'Everyone', { everyone: true, settings: everyone }), ...policies] }
  if (path === '/roles') {
    return {
      roles: [
        { id: 'administrator', name: 'Administrator', description: 'Everything.', capabilities: ALL, builtIn: true },
        { id: 'beancontainer', name: 'BeanContainer', description: 'A shell.', capabilities: ['container.use'], builtIn: true },
        { id: 'auditor', name: 'Auditor', description: 'Looks.', capabilities: ['directory.read'], builtIn: true },
      ],
    }
  }
  if (path === '/providers') {
    return {
      containers: hasShells,
      drives: true,
      providers: [
        { id: 'local', kind: 'local', label: 'Password', domains: [], requireGroups: [], minPassword: 10, maxAttempts: 5, lockMinutes: 15 },
        { id: 'okta', kind: 'oidc', label: 'Okta', domains: ['example.com'], requireGroups: [], issuer: 'https://id.example.com' },
      ],
    }
  }
  if (path === '/containers') return shells
  if (path === '/drives') return { drives }
  if (path.startsWith('/audit')) {
    const entry = { at: '2026-01-02T00:00:00Z', actor: 'ada', detail: null }
    if (path.endsWith('before=9')) return { entries: [{ ...entry, id: 4, action: 'group.create', target: 'Design' }] }
    return { entries: path.includes('before') ? [] : [{ ...entry, id: 9, action: 'user.disable', target: 'okta:bob' }] }
  }
  if (path.endsWith('/effective')) {
    return {
      policy: { ...EVERYONE, apps: ['com.example.crm', 'draw', 'organization'], startup: null, allowContainer: true },
      capabilities: [],
      unrestricted: false,
      policies: [{ name: 'Art', groups: ['Design'] }],
      from: {
        apps: { 'com.example.crm': ['Office'], draw: ['Art', 'Office'] }, allowInstall: ['Everyone'], allowFactoryReset: ['Everyone'],
        allowShutdown: ['Everyone'], sharedDrive: ['Everyone'], startup: ['Everyone'],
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
  policies = [rule(51, 'Kiosk', { description: 'Reception', settings: { apps: ['tracker'] }, groups: [11] })]
  sent = []
  refuse = null
  hasShells = true
  drives = [
    {
      id: 'd1', owner: null, name: 'archive', endpoint: 'https://s3.test', region: 'us-east-1', bucket: 'acme', prefix: 'old/', pathStyle: true,
      readOnly: false, keyHint: '…1234', safeWrites: true, everyone: 'none', groups: [{ id: 11, access: 'read' }],
    },
    { id: 'd2', owner: 2, name: 'bobs', endpoint: 'https://elsewhere.test' },
  ]
  const shell = { started: '2026-01-02T10:00:00Z', memory: 1024 }
  shells = {
    running: [
      { ...shell, key: 'b0b', user: 2, windows: 2, idleSince: null, keep: null },
      { ...shell, key: '90ne', user: null, windows: 0, idleSince: Date.now() - 200 * 60_000, keep: 30, memory: 512 },
    ],
    limits: { memory: 1024, running: 4 },
    defaults: { memory: 1024, running: 4 },
    ceiling: 5120,
  }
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
const groupsField = (sheet: HTMLElement) => within(sheet).getByRole('combobox', { name: 'Groups' })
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
const pick = (name: string, value: string, inside: HTMLElement) =>
  fireEvent.change(within(inside).getByRole('combobox', { name }), { target: { value } })
/** The field called `field`, and what it offers. */
const offers = (field: string, inside: HTMLElement) => {
  fireEvent.focus(within(inside).getByRole('combobox', { name: field }))
  const names = within(inside).queryAllByRole('option').filter((o) => o.classList.contains('org-pick')).map((o) => o.firstElementChild?.textContent)
  fireEvent.blur(within(inside).getByRole('combobox', { name: field }))
  return names
}
const add = (field: string, name: string, inside: HTMLElement) => {
  fireEvent.change(within(inside).getByRole('combobox', { name: field }), { target: { value: name } })
  fireEvent.click([...inside.querySelectorAll<HTMLElement>('.org-pick')].find((o) => o.firstElementChild?.textContent === name)!)
}
const picked = (inside: HTMLElement) => [...inside.querySelectorAll('.org-chosen li > span')].map((n) => n.textContent)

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
    fireEvent.focus(groupsField(sheet))
    fireEvent.click(within(sheet).getByRole('option', { name: /Design/ }))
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

  it('finds a group by typing, and never submits a half-typed name', async () => {
    groups = [team(10, 'Design'), team(11, 'Staff'), team(12, 'Bosses', { description: 'The design board', roles: ['administrator'] })]
    const win = await open()
    fireEvent.click(button('New User…', win))
    const sheet = within(win).getByRole('dialog')
    const field = groupsField(sheet)
    const offered = () => within(sheet).queryAllByRole('option').map((o) => o.firstElementChild?.textContent)
    const chosen = () => [...sheet.querySelectorAll('.org-chosen li > span')].map((n) => n.textContent)
    expect(offered()).toEqual([])
    fireEvent.change(field, { target: { value: 'DESIGN' } })
    expect(offered()).toEqual(['Design', 'Bosses'])
    expect(within(sheet).getByRole('option', { name: /Bosses/ }).textContent).toContain('Gives the role Administrator')
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false)
    expect(chosen()).toEqual(['Bosses'])
    expect(offered()).toEqual([])
    fireEvent.keyDown(field, { key: 'ArrowUp' })
    expect(offered()).toEqual(['Design', 'Staff'])
    fireEvent.change(field, { target: { value: 'nothing like it' } })
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false)
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.click(button('Remove Bosses', sheet))
    expect(chosen()).toEqual([])
    // Escape closes the list, and only then the dialog.
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(offered()).toEqual([])
    expect(within(win).queryByRole('dialog')).toBeTruthy()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(within(win).queryByRole('dialog')).toBeNull()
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
  it('is not offered a group that gives a role, but may help someone with only a shell', async () => {
    groups = [team(10, 'Design'), team(12, 'Bosses', { roles: ['administrator'] }), team(13, 'Devs', { roles: ['beancontainer'] })]
    users.push(person(4, 'dan', { roles: ['beancontainer'] }), person(5, 'flo', { groups: [{ id: 12, name: 'Bosses', sources: ['local'], roles: ['administrator'] }] }))
    as(['directory.read', 'users.manage', 'groups.manage'])
    const win = await open()
    fireEvent.contextMenu(rowOf('Dan', win))
    expect(menuItem('Set Password…').disabled).toBe(false)
    fireEvent.contextMenu(rowOf('Flo', win))
    expect(menuItem('Set Password…').disabled).toBe(true)
    fireEvent.click(button('New User…', win))
    const sheet = within(win).getByRole('dialog')
    fireEvent.focus(groupsField(sheet))
    expect(within(sheet).getAllByRole('option').map((o) => o.textContent)).toEqual(['Design'])
    const cy = await properties('Cy', /^Cy$/)
    tab('Member Of', cy)
    expect(offers('Add to a group', cy)).toEqual(['Design'])
  })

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
    expect((within(cy).getByRole('combobox', { name: 'Add a role' }) as HTMLInputElement).disabled).toBe(true)
    const ada = await properties('Ada', /^Ada$/)
    tab('Roles', ada)
    expect(button('Remove Administrator', ada).disabled).toBe(true)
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
    expect(within(bob).queryByRole('button', { name: 'Remove Staff' })).toBeNull()
    expect(offers('Add to a group', bob)).toEqual(['Design'])
    expect(rowOf('Staff', bob).textContent).toContain('okta')
    add('Add to a group', 'Design', bob)
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /groups/10/members/2' }]))
  })

  it('gives and takes roles one at a time, and says which come through a group', async () => {
    users[2] = person(3, 'cy', { roles: ['auditor'], groups: [{ id: 10, name: 'Design', sources: ['local'], roles: ['beancontainer'] }] })
    await open()
    const cy = await properties('Cy', /^Cy$/)
    tab('Roles', cy)
    expect(rowOf('BeanContainer', cy).textContent).toContain('Through Design')
    expect(within(cy).queryByRole('button', { name: 'Remove BeanContainer' })).toBeNull()
    // Theirs only by way of the group, so it can still be given to them.
    expect(offers('Add a role', cy)).toEqual(['Administrator', 'BeanContainer'])
    add('Add a role', 'Administrator', cy)
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /users/3/roles/administrator' }]))
    fireEvent.click(button('Remove Auditor', cy))
    await waitFor(() => expect(sent.at(-1)).toEqual({ call: 'DELETE /users/3/roles/auditor' }))
  })

  it('adds a member by name, login or email', async () => {
    const win = await open()
    fireEvent.click(button('Groups', win))
    const staff = await properties('Staff', /^Staff$/)
    tab('Members', staff)
    expect(offers('Add a user', staff)).toEqual(['Ada', 'Cy'])
    add('Add a user', 'Cy', staff)
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /groups/11/members/3' }]))
  })

  it('says which policy decides each thing, and through which group it came', async () => {
    await open()
    const cy = await properties('Cy', /^Cy$/)
    tab('Effective Policy', cy)
    await waitFor(() => expect(rowOf('Draw', cy).textContent).toContain('Art, Office'))
    expect(cy.textContent).toContain('Everyone, then Art (through Design).')
    expect(rowOf('Restart', cy).textContent).toMatch(/NoEveryone$/)
    expect(rowOf('Organization', cy).textContent).toContain('Their role')
    expect(rowOf('BeanContainer', cy).textContent).toContain('Their role')
  })

  it('gives a group a policy, and takes it away', async () => {
    const win = await open()
    fireEvent.click(button('Groups', win))
    expect(rowOf('Staff', win).textContent).toContain('Kiosk')
    const design = await properties('Design', /^Design$/)
    tab('Policies', design)
    expect(offers('Add a policy', design)).toEqual(['Kiosk'])
    add('Add a policy', 'Kiosk', design)
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /groups/10/policies/51' }]))
    const staff = await properties('Staff', /^Staff$/)
    tab('Policies', staff)
    fireEvent.click(button('Remove Kiosk', staff))
    await waitFor(() => expect(sent.at(-1)).toEqual({ call: 'DELETE /groups/11/policies/51' }))
  })
})

describe('a thousand people', () => {
  beforeEach(() => {
    const staff = { id: 11, name: 'Staff', sources: ['local' as const], roles: ['auditor'] }
    users = [users[0], ...Array.from({ length: 1000 }, (_, i) => person(100 + i, `u${String(i).padStart(4, '0')}`, { groups: [staff], disabled: i === 700 }))]
    groups = [team(10, 'Design'), team(11, 'Staff', { members: 1000, roles: ['auditor'] })]
  })
  const start = async () => {
    render(<Desktop />)
    act(() => void launchApp(ORGANIZATION.id))
    await waitFor(() => expect(windowOf(/^Organization$/).textContent).toContain('1,001 users'))
    return windowOf(/^Organization$/)
  }

  it('draws a part of the list, and more as it is scrolled', async () => {
    const win = await start()
    expect(within(win).getByRole('table').getAttribute('aria-rowcount')).toBe('1002')
    expect(win.querySelectorAll('tbody tr')).toHaveLength(150)
    fireEvent.scroll(win.querySelector('.org-table')!)
    expect(win.querySelectorAll('tbody tr')).toHaveLength(300)
    fireEvent.change(within(win).getByRole('searchbox', { name: 'Search' }), { target: { value: 'u0900' } })
    expect(win.querySelectorAll('tbody tr')).toHaveLength(1)
    fireEvent.change(within(win).getByRole('searchbox', { name: 'Search' }), { target: { value: '' } })
    pick('Show', 'disabled', win)
    expect([...win.querySelectorAll('tbody tr')].map((n) => n.firstElementChild?.textContent)).toEqual(['U0700'])
  })

  it('counts who holds a role, and lists them in its Properties', async () => {
    const win = await start()
    fireEvent.click(button('Roles', within(win).getByRole('navigation')))
    expect(rowOf('Auditor', win).textContent).toBe('AuditorLooks.11,000')
    const auditor = await properties('Auditor', /^Auditor$/)
    expect(auditor.textContent).toContain('1,000 holders')
    fireEvent.change(within(auditor).getByRole('searchbox'), { target: { value: 'u0042' } })
    expect(auditor.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(within(auditor).queryByRole('button', { name: 'Remove U0042' })).toBeNull()
    add('Add a user', 'U0042', auditor)
    await waitFor(() => expect(sent).toEqual([{ call: 'PUT /users/142/roles/auditor' }]))
    expect(offers('Add a user', auditor)).toHaveLength(50)
    tab('Groups', auditor)
    fireEvent.click(button('Remove Staff', auditor))
    await waitFor(() => expect(sent.at(-1)).toEqual({ call: 'DELETE /groups/11/roles/auditor' }))
  })
})

describe('policies', () => {
  const openPolicy = async (name: string) => {
    const win = await open()
    fireEvent.click(button('Policies', win))
    return properties(name, new RegExp(`^${name}$`))
  }
  const openEveryone = () => openPolicy('Everyone')

  it('lists Everyone first, and never offers to delete it', async () => {
    const win = await open()
    fireEvent.click(button('Policies', win))
    expect(within(win).getAllByRole('row').slice(1).map((n) => n.firstElementChild?.textContent)).toEqual(['Everyone', 'Kiosk'])
    expect(rowOf('Kiosk', win).textContent).toBe('KioskReception111 app')
    fireEvent.contextMenu(rowOf('Everyone', win))
    expect(menuItem('Delete…').disabled).toBe(true)
    fireEvent.contextMenu(rowOf('Kiosk', win))
    fireEvent.click(menuItem('Delete…'))
    await waitFor(() => expect(alertButton('Delete')).toBeTruthy())
    expect(document.querySelector('.b-alert')!.textContent).toContain('Staff has it')
    fireEvent.click(alertButton('Delete'))
    await waitFor(() => expect(sent).toEqual([{ call: 'DELETE /policies/51' }]))
  })

  it('makes one, which decides nothing until it is told to', async () => {
    const win = await open()
    fireEvent.click(button('Policies', win))
    fireEvent.click(button('New Policy…', win))
    const sheet = within(win).getByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('Name'), { target: { value: 'Art' } })
    policies.push(rule(3, 'Art'))
    fireEvent.click(button('Add Policy', sheet))
    await waitFor(() => expect(windowOf(/^Art$/)).toBeTruthy())
    expect(sent).toEqual([{ call: 'POST /policies', body: { name: 'Art', description: '' } }])
    const art = windowOf(/^Art$/)
    expect((within(art).getByRole('combobox', { name: 'Apps' }) as HTMLSelectElement).selectedOptions[0].textContent).toBe('Same as Everyone (2 apps)')
    pick('Restart and shut down', 'yes', art)
    pick('Shared drive', 'read', art)
    pick('Shared drive', '', art)
    // A list begins as what they have already.
    pick('Apps', 'list', art)
    expect(picked(art)).toEqual(['Tracker', 'com.example.crm'])
    expect(offers('Add an app', art)).not.toContain('BeanContainer')
    expect(offers('Add an app', art)).not.toContain('Claude')
    add('Add an app', 'Draw', art)
    fireEvent.click(button('Save', art))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toEqual({
      call: 'PATCH /policies/3',
      body: { settings: { allowShutdown: true, apps: ['tracker', 'com.example.crm', 'draw'] } },
    })
  })

  it('is as it was once a choice is put back, whatever order the settings are in', async () => {
    policies = [rule(51, 'Kiosk', { settings: { apps: ['tracker'], allowInstall: false } })]
    const win = await openPolicy('Kiosk')
    pick('Apps', '', win)
    expect(button('Save', win).disabled).toBe(false)
    pick('Apps', 'list', win)
    fireEvent.click(button('Remove com.example.crm', win))
    expect(button('Save', win).disabled).toBe(true)
  })

  it('sends only what was changed, and gives it to groups at once', async () => {
    const win = await openPolicy('Kiosk')
    tab('General', win)
    fireEvent.change(within(win).getByLabelText('Name'), { target: { value: 'Front desk' } })
    // Meanwhile somebody changes something else about it: no quarrel.
    policies = [rule(51, 'Kiosk', { settings: { apps: '*' }, groups: [11] })]
    fireEvent.click(button('Save', win))
    await waitFor(() => expect(sent).toEqual([{ call: 'PATCH /policies/51', body: { name: 'Front desk' } }]))
    tab('Groups', win)
    expect(button('Remove Staff', win).disabled).toBe(false)
    add('Add a group', 'Design', win)
    await waitFor(() => expect(sent.at(-1)).toEqual({ call: 'PUT /groups/10/policies/51' }))
  })

  it('is read only where a group that manages something has it', async () => {
    groups[1].roles = ['auditor']
    as(['directory.read', 'policies.manage'])
    const win = await openPolicy('Kiosk')
    expect(win.textContent).toContain('only an Administrator can change it')
    expect(win.querySelector('fieldset')!.disabled).toBe(true)
    tab('Groups', win)
    expect(offers('Add a group', win)).toEqual(['Design'])
    expect(button('Remove Staff', win).disabled).toBe(true)
  })

  it('keeps the ids it does not know', async () => {
    const win = await openEveryone()
    expect(picked(win)).toEqual(['Tracker', 'com.example.crm'])
    add('Add an app', 'Pulse', win)
    // A package is not one of the desktop's own: added by its identifier, once.
    fireEvent.change(within(win).getByRole('combobox', { name: 'Add an app' }), { target: { value: 'com.example.crm' } })
    expect(win.querySelector('.org-pick')).toBeNull()
    add('Add an app', 'com.example.wiki', win)
    fireEvent.click(button('Save', win))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect([...((sent[0].body as OrgPolicy).settings.apps as string[])].sort()).toEqual(['com.example.crm', 'com.example.wiki', 'pulse', 'tracker'])
  })

  it('shows the ids someone else has saved, not those it opened with', async () => {
    const win = await openEveryone()
    everyone = { ...EVERYONE, apps: ['tracker', 'com.example.other'] }
    await act(() => useOrg.getState().load())
    expect(picked(win)).toEqual(['Tracker', 'com.example.other'])
  })

  it('asks before closing over an unsaved change', async () => {
    const win = await openEveryone()
    expect(within(win).queryByRole('option', { name: /Same as/ })).toBeNull()
    pick('Apps', 'all', win)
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
    expect(sent[0]).toMatchObject({ call: 'PATCH /policies/50', body: { settings: { ...EVERYONE, apps: '*' } } })
  })

  it('does not quietly replace what someone else saved meanwhile', async () => {
    const win = await openEveryone()
    add('Add an app', 'Pulse', win)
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
    describeEntry({ id: 1, at: '', actor: '', action: 'policy.set', target: '', detail: { name: 'Desk', settings: { apps: ['tracker'], allowInstall: false, startup: [] } } }),
  ).toBe('name: Desk; apps: tracker; no installing; opens: nothing')
  const old = { apps: null, allowInstall: true, sharedDrive: 'none', startup: null, priority: 100 }
  expect(describeEntry({ id: 1, at: '', actor: '', action: 'policy.set', target: '', detail: old })).toBe(
    'every app; installing; shared drive: none; opens their own list',
  )
})

describe('containers', () => {
  const containers = async () => {
    const win = await open()
    fireEvent.click(button('Containers', win))
    await waitFor(() => expect(rowOf('Bob', win)).toBeTruthy())
    return win
  }

  it('lists what is running, one of somebody deleted too', async () => {
    const win = await containers()
    const cells = (text: string) => [...rowOf(text, win).children].map((c) => c.textContent)
    expect(cells('Bob').slice(0, 3)).toEqual(['Bob', 'bob', '2 open'])
    expect(cells('Bob').slice(4)).toEqual(['Until stopped', '1 GB'])
    expect(cells('A deleted user')[2]).toBe('None for 3 hours')
    expect(cells('A deleted user').slice(4)).toEqual(['30 minutes', '512 MB'])
    expect(within(win).getAllByRole('status')[0].textContent).toBe('2 of 4 running. Each gets 1 GB of memory when it starts.')
  })

  it('stops the one selected, once that is confirmed', async () => {
    const win = await containers()
    expect(button('Stop…', win).disabled).toBe(true)
    fireEvent.click(rowOf('Bob', win))
    fireEvent.click(button('Stop…', win))
    await waitFor(() => expect(alertButton('Stop')).toBeTruthy())
    expect(document.querySelector('.b-alert')?.textContent).toContain('Bob’s container')
    expect(sent).toEqual([])
    shells = { ...shells, running: shells.running.slice(1) }
    fireEvent.click(alertButton('Stop'))
    await waitFor(() => expect(rowOf('Bob', win)).toBeUndefined())
    expect(sent).toEqual([{ call: 'POST /containers/b0b/stop' }])
    expect(button('Stop…', win).disabled).toBe(true)
  })

  it('sets the limits, adding them up, and keeps what was typed when refused', async () => {
    const win = await containers()
    fireEvent.click(button('Limits…', win))
    const sheet = within(win).getByRole('dialog')
    const type = (label: RegExp, value: string) => fireEvent.change(within(sheet).getByLabelText(label), { target: { value } })
    const sum = () => within(sheet).getByRole('status').textContent
    expect(sum()).toBe('Up to 4 GB together, of the 5 GB this server has for them.')
    expect(button('Use Server Defaults', sheet).disabled).toBe(true)
    type(/at once/, 'many')
    expect(sum()).toBe('')
    fireEvent.click(button('Save', sheet))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toMatch(/whole numbers/))
    expect(sent).toEqual([])
    type(/at once/, '8')
    type(/Memory/, '512')
    refuse = 'Too much.'
    fireEvent.click(button('Save', sheet))
    await waitFor(() => expect(within(sheet).getByRole('alert').textContent).toBe('Too much.'))
    refuse = null
    fireEvent.click(button('Save', sheet))
    await waitFor(() => expect(within(win).queryByRole('dialog')).toBeNull())
    expect(sent.at(-1)).toEqual({ call: 'PUT /containers/limits', body: { running: 8, memory: 512 } })
  })

  it('is for looking at without the capability, and not there without BeanContainer', async () => {
    as(['directory.read'])
    const win = await containers()
    fireEvent.click(rowOf('Bob', win))
    expect(button('Stop…', win).disabled).toBe(true)
    expect(button('Limits…', win).disabled).toBe(true)
    hasShells = false
    await act(() => useOrg.getState().load())
    expect(within(win).queryByRole('button', { name: 'Containers' })).toBeNull()
  })
})

describe('drives', () => {
  const openDrives = async () => {
    const win = await open()
    fireEvent.click(button('Drives', win))
    await waitFor(() => expect(rowOf('archive', win)).toBeTruthy())
    return win
  }

  it('lists the organisation’s, and of a personal one only whose it is and where it goes', async () => {
    const win = await openDrives()
    expect(rowOf('archive', win).textContent).toContain('1 group')
    expect(rowOf('bobs', win).textContent).toBe('bobsBobOnly themelsewhere.test')
    fireEvent.contextMenu(rowOf('bobs', win))
    expect(menuItem('Properties…').disabled).toBe(true)
    fireEvent.click(menuItem('Remove…'))
    await waitFor(() => expect(document.querySelector('.b-alert-text')?.textContent).toContain('Bob loses it'))
    fireEvent.click(alertButton('Remove'))
    await waitFor(() => expect(sent.map((s) => s.call)).toEqual(['DELETE /drives/d2']))
  })

  it('gives one to a group, without touching its keys', async () => {
    const win = await openDrives()
    fireEvent.doubleClick(rowOf('archive', win))
    await waitFor(() => expect(windowOf(/^archive$/)?.textContent).toContain('Who has it'))
    const drive = windowOf(/^archive$/)
    add('Add a group', 'Design', drive)
    pick('Design', 'write', drive)
    fireEvent.click(button('Remove Staff', drive))
    fireEvent.click(button('Save', drive))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      call: 'PUT /drives/d1',
      body: { name: 'archive', everyone: 'none', groups: [{ id: 10, access: 'write' }], accessKeyId: '', secretAccessKey: '' },
    })
    expect(sent[0].body).not.toHaveProperty('keyHint')
    await waitFor(() => expect(windowOf(/^archive$/)).toBeFalsy())
  })

  it('are not there for someone who may not manage them', async () => {
    as(['directory.read'])
    const win = await open()
    expect(within(win).queryByRole('button', { name: 'Drives' })).toBeNull()
  })
})
