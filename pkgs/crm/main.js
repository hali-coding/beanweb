/*
 * Mini CRM -- the sample BeanWeb Pro app, and the worked example of a package
 * that comes with a service (docs/pro-apps.md).
 *
 * The frontend is an ordinary sandboxed package: plain ES2020, no build step,
 * no network of its own. Everything it shows comes from `bw.api`, which the
 * host hands to the Pro server's gateway; the gateway checks the user may use
 * this app, signs who they are, and forwards to the CRM service the
 * organisation deployed (proapps/crm/). So there is no login here, no token,
 * and no server address -- the package names paths on its own service and
 * nothing else.
 *
 * Three tabs over the one service: the Pipeline (deals, on a board), Complaints
 * (a queue, the most urgent first) and Companies. Each is a list and a detail
 * pane; `show()` switches between them.
 *
 * The window is built from the desktop's own widgets (`bw.ui`, and the same `.b-*`
 * classes in the markup below), so all the CSS here is layout, and the few
 * colours the desktop has no name for.
 *
 * Nothing here refreshes on a timer. Every call counts as the user being
 * active, so a window polling in the background would keep a session alive
 * that the server is meant to end when nobody is there.
 */

const { ui } = bw
const { el } = ui

const style = document.createElement('style')
style.textContent = `
/* Used on --document, never on the panel: no colour can be read on the dark one. */
:root { --crm-link: #24478f; --crm-flag: #8a4b00; --crm-late: #a3261b; --crm-badge-text: #ffffff; }
:root[data-theme="dark"] { --crm-link: #a8c0ff; --crm-flag: #ffc87a; --crm-late: #ffb3a8; }

.crm-badge { display: inline-block; min-width: 14px; padding: 0 3px; margin-left: 5px; background: var(--alert-stop);
  color: var(--crm-badge-text); font-size: var(--fs-small); line-height: 13px; text-align: center; font-weight: 700; }
.crm-search { flex: 0 1 170px; min-width: 90px; }
.crm-sum { padding: 0 2px; }
.crm-sum:empty { display: none; }
.crm-main { flex: 1 1 auto; min-height: 0; display: flex; gap: 6px; padding: 6px; position: relative; }

/* The bevel is on a frame around what scrolls, or the rows would cover it. */
.crm-well { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; padding: calc(2 * var(--hairline)); background: var(--document); }
.crm-well > .b-scroll { flex: 1 1 auto; min-width: 0; }
.crm-companies { flex: 0 0 220px; }
.crm-companies .b-list-item { display: block; height: auto; padding: 3px 6px; overflow: hidden; text-overflow: ellipsis; }
.crm-companies small { display: block; overflow: hidden; text-overflow: ellipsis; }
small { font-size: var(--fs-small); }
/* The browser's own grey cannot be read on dark paper. */
::placeholder { color: var(--panel-text-dim); opacity: 1; }

.crm-board { flex: 1 1 auto; min-width: 0; display: flex; gap: 6px; }
.crm-col { flex: 1 0 146px; display: flex; flex-direction: column; min-width: 0; min-height: 0; padding: 2px; background: var(--panel-darken-1); }
.crm-col[data-over=true] { background: var(--list-selected); color: var(--list-selected-text);
  outline: calc(2 * var(--hairline)) dashed var(--navigation); outline-offset: -3px; }
.crm-col[data-over=true] .crm-sum { color: inherit; }
.crm-col h2 { margin: 0; padding: 4px 5px 0; font-size: var(--fs-plain); }
.crm-col .crm-sum { display: block; padding: 0 5px 4px; min-height: 19px; }
.crm-cards { flex: 1 1 auto; min-height: 0; padding: 0 4px 2px; }
.crm-card { margin-bottom: 4px; padding: 4px 6px; background: var(--document); color: var(--document-text);
  border: var(--hairline) solid var(--panel-darken-3); border-left: 4px solid var(--panel-darken-3); overflow-wrap: anywhere; }
.crm-card[data-flag=true] { border-left-color: var(--alert-warn); }
.crm-card[data-selected=true] { background: var(--list-selected); color: var(--list-selected-text); }
.crm-card b { display: block; }
.crm-foot { display: flex; justify-content: space-between; gap: 6px; margin-top: 2px; }
.crm-foot span { white-space: nowrap; }
.crm-foot span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.crm-card:focus-visible, .crm-well tr:focus-visible { outline: calc(2 * var(--hairline)) solid var(--navigation); outline-offset: -2px; }

.crm-sub, .crm-sum, .crm-empty { color: var(--panel-text-dim); }
.crm-flag { color: var(--crm-flag); font-weight: 700; }
.crm-late { color: var(--crm-late); font-weight: 700; }
/* What is picked has one text colour, as in every list here. */
[data-selected=true] :is(.crm-sub, .crm-flag, .crm-late) { color: inherit; }
.b-table td { overflow-wrap: anywhere; border-bottom: var(--hairline) solid var(--panel-darken-2); }
.crm-empty { margin: 0; padding: 20px; text-align: center; }
.crm-refused { flex: 1 1 auto; color: var(--panel-text); }

.crm-detail { overflow: auto; padding: 6px 9px; color: var(--document-text); overflow-wrap: anywhere; }
.crm-side { flex: 0 0 320px; }
.crm-detail h1 { margin: 0; font-size: 14px; line-height: 18px; }
.crm-detail h2 { margin: 14px 0 6px; font-size: var(--fs-plain); border-bottom: var(--hairline) solid var(--panel-darken-2); }
.crm-facts { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; margin: 10px 0 0; align-items: center; }
.crm-facts dt { color: var(--panel-text-dim); }
.crm-facts dd { margin: 0; min-width: 0; }
.crm-facts .b-select { max-width: 100%; }
.crm-acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.crm-pre { white-space: pre-wrap; margin: 8px 0 0; }
.crm-detail p { margin: 6px 0; }
.crm-ends { width: 1px; white-space: nowrap; }
.crm-notes { margin: 8px 0 0; padding: 0; list-style: none; }
.crm-notes li { padding: 5px 0; border-bottom: var(--hairline) solid var(--panel-darken-2); white-space: pre-wrap; }
.crm-notes li[data-kind=change] { padding: 2px 0; border: none; color: var(--panel-text-dim); }
.crm-meta { display: flex; align-items: center; gap: 6px; white-space: normal; }
.crm-meta span { color: var(--panel-text-dim); font-size: var(--fs-small); }
.crm-row { display: flex; gap: 6px; align-items: flex-start; }
.crm-row > textarea, .crm-row > div { flex: 1 1 auto; min-width: 0; }
.crm-link { white-space: normal; border: none; background: none; padding: 0; color: var(--crm-link); text-align: left; text-decoration: underline; }
.crm-link:focus-visible { outline: calc(2 * var(--hairline)) solid var(--navigation); outline-offset: 1px; }

body > .b-statusline { padding-right: 18px; } /* clear of the window's resize corner */
.crm-said { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* A refusal is shown whole, and marked as the sheets mark theirs. */
.b-statusline[data-bad=true] { height: auto; min-height: 17px; }
[data-bad=true] > .crm-said { white-space: normal; padding-left: 6px; border-left: 4px solid var(--alert-stop); color: var(--panel-text); font-weight: 700; }

.crm-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 8px; }
.crm-fields .b-field { grid-column: span 2; }
.crm-fields .crm-half { grid-column: span 1; }

@media (max-width: 680px) {
  .crm-search { flex: 1 1 70px; min-width: 60px; }
  .b-toolbar .crm-sum { order: 1; flex: 1 0 100%; }
  .crm-who { display: none; }
  .crm-side { position: absolute; inset: 6px; }
  .crm-companies { flex-basis: 150px; }
}`
document.head.appendChild(style)

/* --- the window's own parts ------------------------------------------------- */

const TABS = { deals: 'Pipeline', complaints: 'Complaints', companies: 'Companies' }

const tabRow = ui.tabs(
  Object.entries(TABS).map(([id, label]) => ({ id, label })),
  // Nothing can be drawn before the service has said what the choices are.
  { label: 'What to show', onSelect: (id) => (state.options ? show(id) : tabRow.select(state.tab)) },
)
const bar = ui.toolbar()
const main = el('div', { class: 'crm-main' })
const said = el('span', { class: 'crm-said' }, 'Connecting…')
const unsent = el('span')
const whoami = el('span', { class: 'crm-who' })
const statusLine = ui.statusLine(said, unsent, whoami)
document.body.append(tabRow, bar, main, statusLine)

const $ = (sel) => document.querySelector(sel)

/* --- text ------------------------------------------------------------------ */

/** Text for HTML. Everything from the service is data, never markup. */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const when = (iso) => {
  const d = new Date(iso)
  return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** A calendar day, `2027-03-01`: read as local midnight, or it shows as the day before west of UTC. */
const dayText = (s) => {
  if (!s) return ''
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: 'medium' })
}

const money = (value, currency) => {
  const digits = Number.isInteger(value) ? 0 : 2
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
    }).format(value)
  } catch {
    return `${value} ${currency}`
  }
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** How far off a moment is, in the largest unit that says something. */
const distance = (iso) => {
  const ms = Math.abs(new Date(iso) - Date.now())
  const hours = Math.round(ms / 36e5)
  return hours < 1 ? 'under an hour' : hours < 48 ? plural(hours, 'hour') : plural(Math.round(ms / 864e5), 'day')
}

/* --- state ------------------------------------------------------------------ */

const state = {
  tab: 'deals',
  me: null,
  options: null,
  people: [],
  /** Each tab's filters, list and selection, kept while another is showing. */
  deals: { view: 'open', owner: '', q: '', list: null, totals: [], currency: 'EUR', selected: null, detail: null },
  complaints: { view: 'open', owner: '', q: '', list: null, summary: null, selected: null, detail: null },
  companies: { q: '', list: null, selected: null, detail: null },
}

/** Comments being typed, by what they are on, so a repaint does not eat them. */
const drafts = new Map()

/** Whether a sheet is up with something typed into it. */
let sheetEdited = false
let unsavedShown = false

/**
 * What closing the window would throw away: an edited sheet, or a comment not
 * sent. There is no `onSave`: either would go to the whole organisation, which
 * is not what a close box is for, so the desktop offers only to stay or to go.
 */
function markUnsaved() {
  unsent.textContent = drafts.size ? plural(drafts.size, 'unsent comment') : ''
  const now = sheetEdited || drafts.size > 0
  if (now === unsavedShown) return
  unsavedShown = now
  void bw.setDirty(now)
}

/** What a tab calls one of its things, and where the thing is in a detail answer. */
const NOUN = { deals: 'deal', complaints: 'complaint', companies: 'company' }

function status(text, bad = false) {
  said.textContent = text
  said.title = text
  statusLine.dataset.bad = String(bad)
}

const explain = (err) =>
  err.status === 503
    ? "The CRM's service is not running. Ask your administrator to deploy it from Coffee Shop."
    : err.message

/** The thing on show, once it is the one that was picked and not the one before it. */
const current = (tab) => {
  const row = state[tab].detail?.[NOUN[tab]]
  return row && String(row.id) === state[tab].selected ? row : null
}

/** Every call goes through here, so a failure is said in one place. */
async function api(method, path, data) {
  try {
    return await bw.api.json(method, path, data)
  } catch (err) {
    status(explain(err), true)
    throw err
  }
}

/** Run something started by a click. `api` has already said what went wrong. */
const go = (promise) => void promise.catch((err) => status(explain(err), true))

/* --- a sheet, since a sandboxed frame has no prompt() ------------------- */

function control(f) {
  const common = { name: f.name, required: !!f.required, value: f.value ?? '' }
  if (f.options) {
    const known = f.options.some(([v]) => String(v) === String(common.value))
    return ui.select(
      f.options.map(([value, label]) => ({ value, label })),
      { ...common, value: known ? common.value : f.options[0][0] },
    )
  }
  if (f.type === 'textarea') return ui.textField({ ...common, multiline: true, maxLength: f.max })
  return ui.textField({
    ...common,
    type: f.type,
    ...(f.type === 'number' ? { min: '0', step: 'any' } : { maxLength: f.max ?? 200 }),
    ...(f.suggest ? { list: `suggest-${f.name}` } : {}),
  })
}

/**
 * Ask for some fields and hand them to `submit`. The sheet stays up until that
 * succeeds, so a refusal costs nobody what they typed. Resolves what `submit`
 * returned, or null when cancelled.
 */
async function sheet(title, fields, submitLabel, submit) {
  const inputs = fields.map(control)
  const read = () => Object.fromEntries(fields.map((f, i) => [f.name, inputs[i].value]))
  const before = JSON.stringify(read())
  const edited = () => {
    // A half-typed date or number reads back as '', and is still something typed.
    sheetEdited = JSON.stringify(read()) !== before || inputs.some((i) => i.validity.badInput)
    markUnsaved()
  }
  const content = el(
    'div',
    { class: 'crm-fields', onInput: edited, onChange: edited },
    fields.map((f, i) => {
      const field = ui.field(f.label, [
        inputs[i],
        f.suggest && el('datalist', { id: `suggest-${f.name}` }, f.suggest.map((value) => el('option', { value }))),
      ])
      if (f.half) field.classList.add('crm-half')
      return field
    }),
  )
  try {
    return await ui.sheet({
      title,
      content,
      ok: submitLabel,
      width: 440,
      submit: async () => {
        fields.forEach((f, i) => {
          const wrong =
            f.required && !inputs[i].value.trim()
              ? `${f.label} is required.`
              : inputs[i].validity.badInput // it would save as nothing
                ? `${f.label} is not finished.`
                : ''
          if (!wrong) return
          inputs[i].focus()
          throw new Error(wrong)
        })
        try {
          return (await submit(read())) ?? true
        } catch (err) {
          throw new Error(explain(err))
        }
      },
    })
  } finally {
    sheetEdited = false
    markUnsaved()
  }
}

/* --- the fields sheets share -------------------------------------------- */

const pairs = (table) => Object.entries(table).map(([id, v]) => [id, typeof v === 'string' ? v : v.label])

/** `row`'s own owner is always among them, or the menu would show an owned thing as nobody's. */
const ownerOptions = (row) => {
  const people = state.people.map((p) => [p.sub, p.display_name])
  if (row?.owner_sub && !people.some(([sub]) => sub === row.owner_sub)) people.push([row.owner_sub, row.owner_name])
  return [['', 'Nobody yet'], ...people]
}

/**
 * Who something is from. One field: a name the CRM already has links to that
 * company, any other is kept as typed until someone adds it.
 */
function customerFields(row, companies) {
  return [
    { name: 'customer', label: 'Company or customer', required: true, value: row?.customer, suggest: companies.map((c) => c.name) },
    { name: 'contact_name', label: 'Contact', value: row?.contact_name },
    { name: 'contact_email', label: 'Email', max: 320, half: true, value: row?.contact_email },
    { name: 'contact_phone', label: 'Phone', max: 50, half: true, value: row?.contact_phone },
  ]
}

const allCompanies = async () => (await api('GET', 'companies')).companies

function linkCustomer(out, companies) {
  if (!('customer' in out)) return out
  const name = out.customer.trim().toLowerCase()
  const match = companies.find((c) => c.name.toLowerCase() === name)
  return { ...out, company_id: match ? match.id : null }
}

/** Only what was changed in the sheet, so saving puts back nothing a colleague has since edited. */
const changedFrom = (fields, out) =>
  Object.fromEntries(fields.filter((f) => out[f.name] !== String(f.value ?? '')).map((f) => [f.name, out[f.name]]))

/**
 * Save an edit against the version on screen. If someone got there first, load
 * theirs and say so: pressing the button again then puts this edit on top of
 * it, which is for a person to decide.
 */
async function patch(tab, id, changes) {
  const t = state[tab]
  try {
    const answer = await bw.api.json('PATCH', `${tab}/${id}`, { version: t.detail[NOUN[tab]].version, ...changes })
    // Something else may have been picked meanwhile.
    if (t.selected === String(id)) t.detail = answer
  } catch (err) {
    if (err.status === 409) await select(tab, id).catch(() => undefined)
    status(explain(err), true)
    throw err
  }
  paintDetail(tab)
  await reload(tab)
}

/* --- loading ----------------------------------------------------------------- */

/** The newest request of each kind: an older answer arriving late is dropped. */
const latest = {}
async function newest(kind, promise) {
  const mine = (latest[kind] = {})
  const value = await promise
  return latest[kind] === mine ? value : undefined
}

const query = (t) => {
  const p = new URLSearchParams()
  for (const key of ['view', 'owner', 'q']) if (t[key]) p.set(key, t[key])
  const s = p.toString()
  return s ? `?${s}` : ''
}

/** Load a tab's list again, with the counts on the tabs and who there is to assign to. */
async function reload(tab = state.tab) {
  const t = state[tab]
  const [answer, summary, who] = await Promise.all([
    newest(tab, api('GET', tab + query(t))),
    newest('summary', api('GET', 'summary')),
    newest('people', api('GET', 'people')),
  ])
  if (who) state.people = who.people
  if (summary) {
    state.complaints.summary = summary.complaints
    badge('deals', summary.deals.unclaimed + summary.deals.attention,
      `${plural(summary.deals.unclaimed, 'new lead')} with nobody on ${summary.deals.unclaimed === 1 ? 'it' : 'them'}, ${summary.deals.attention} needing attention`)
    badge('complaints', summary.complaints.overdue, `${summary.complaints.overdue} overdue`)
  }
  if (answer) {
    t.list = answer[tab]
    t.more = answer.more ?? t.list.length === 500
    if (tab === 'deals') Object.assign(t, { totals: answer.totals, currency: answer.currency })
  }
  if (state.tab === tab) {
    if (answer) paintList(tab)
    if (summary || answer) status(sentence(tab))
  }
}

function badge(tab, n, title) {
  tabRow.setLabel(tab, TABS[tab], n ? el('span', { class: 'crm-badge', title, 'aria-label': title }, n) : null)
}

function sentence(tab) {
  const t = state[tab]
  if (!t.list) return ''
  const n = t.list.length
  const shown = t.more ? `The first ${n}` : String(n)
  if (tab === 'companies') return `${shown} ${n === 1 ? 'company' : 'companies'}`
  if (tab === 'deals') return `${shown} ${n === 1 ? 'deal' : 'deals'}`
  const s = t.summary
  const recent = s?.recent.map((r) => `${state.options.categories[r.category] ?? r.category} ${r.count}`).join(', ')
  return (
    `${shown} ${n === 1 ? 'complaint' : 'complaints'}` +
    (s ? ` · ${s.overdue} overdue · ${s.unassigned} with nobody on ${s.unassigned === 1 ? 'it' : 'them'}` : '') +
    (recent ? ` · Last 90 days: ${recent}` : '')
  )
}

async function select(tab, id) {
  const t = state[tab]
  t.selected = String(id)
  markSelected(tab)
  syncMenus()
  let detail
  try {
    detail = await newest(`${tab}-detail`, api('GET', `${tab}/${id}`))
  } catch (err) {
    if (t.selected === String(id)) {
      t.selected = null
      t.detail = null
      if (state.tab === tab) {
        markSelected(tab)
        paintDetail(tab)
      }
    }
    throw err
  }
  if (!detail || t.selected !== String(id)) return
  t.detail = detail
  if (state.tab === tab) paintDetail(tab)
}

/** Go to one thing, wherever it lives. */
async function open(tab, id) {
  if (state.tab !== tab) show(tab)
  await select(tab, id)
}

/* --- the frame around each tab ------------------------------------------- */

const VIEWS = {
  deals: [['open', 'Open'], ['won', 'Won'], ['lost', 'Lost']],
  complaints: [['open', 'Open'], ['resolved', 'Resolved'], ['closed', 'Closed']],
}
const OWNERS = [['', 'Everyone’s'], ['me', 'Mine'], ['none', 'Nobody’s yet']]
const NEW = { deals: 'New Deal…', complaints: 'New Complaint…', companies: 'New Company…' }

const options = (list, value) =>
  list.map(([v, label]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`).join('')

const choices = (list) => list.map(([value, label]) => ({ value, label }))

/** The tab's list, and the parts of the toolbar something else may change. */
let list = null
const sum = el('span', { class: 'crm-sum' })
const filters = {}

function show(tab) {
  state.tab = tab
  const t = state[tab]
  tabRow.select(tab)
  const pick = (key, label, of) =>
    (filters[key] = ui.select(choices(of), { label, value: t[key], onChange: (value) => setFilter(key, value) }))
  filters.q = ui.textField({ type: 'search', class: 'crm-search', placeholder: 'Search…', label: `Search ${TABS[tab]}`, value: t.q, onInput: search })
  sum.replaceChildren()
  bar.replaceChildren(
    ui.button(NEW[tab], () => go(act('new'))),
    ui.separator(),
    ...(VIEWS[tab] ? [pick('view', 'Show', VIEWS[tab]), pick('owner', 'Whose', OWNERS)] : []),
    filters.q,
    ui.spacer(),
    sum,
    // Here as well as in the menu: nothing in this window refreshes by itself.
    ui.button('Refresh', refresh),
  )

  const well = (...inside) => el('div', { class: 'crm-well bevel-sunken' }, inside)
  if (tab === 'companies') {
    list = ui.list([], { label: 'Companies', onSelect: (id) => go(select('companies', id)) })
  } else {
    list = el('div', { class: tab === 'deals' && t.view === 'open' ? 'crm-board b-scroll' : 'b-scroll' })
  }
  const frame = tab === 'deals' ? el('div', { style: 'display:contents' }, list) : well(list)
  if (tab === 'companies') frame.classList.add('crm-companies')
  const pane = well(el('section', { id: 'detail', class: 'crm-detail b-scroll selectable', 'aria-label': 'Details' }))
  if (tab !== 'companies') pane.classList.add('crm-side')
  main.replaceChildren(frame, pane)
  paintList(tab)
  paintDetail(tab)
  status(sentence(tab))
  go(reload(tab))
}

const selectedAttr = (t, row) => {
  const on = String(row.id) === t.selected
  return `aria-selected="${on}" data-selected="${on}"`
}

function markSelected(tab) {
  if (state.tab !== tab) return
  if (tab === 'companies') return list.select(state[tab].selected)
  for (const row of list.querySelectorAll('[data-id]')) {
    const on = String(row.dataset.id === state[tab].selected)
    row.setAttribute('aria-selected', on)
    row.dataset.selected = on
  }
}

const emptyLine = (text) => el('p', { class: 'crm-empty' }, text)

function paintList(tab) {
  const t = state[tab]
  if (tab === 'companies') {
    list.setItems((t.list ?? []).map(companyItem), t.selected)
    if (!t.list?.length) list.append(emptyLine(!t.list ? 'Loading…' : t.q ? 'Nothing matches.' : 'No companies yet.'))
    return
  }
  // Drawn again under whoever is using it: keep their place, and the keyboard.
  const held = list.contains(document.activeElement) ? document.activeElement.dataset.id : null
  const places = [...list.querySelectorAll('.crm-cards')].map((c) => c.scrollTop)
  if (tab === 'deals') paintDeals(t)
  else if (t.list) list.innerHTML = complaintsHtml(t)
  if (!t.list) list.replaceChildren(emptyLine('Loading…'))
  list.querySelectorAll('.crm-cards').forEach((c, i) => { c.scrollTop = places[i] ?? 0 })
  if (held) list.querySelector(`[data-id="${held}"]`)?.focus({ preventScroll: true })
}

function paintDetail(tab) {
  syncMenus()
  if (state.tab !== tab) return
  const t = state[tab]
  const pane = $('#detail')
  if (tab !== 'companies') pane.parentNode.hidden = !t.detail
  if (!t.detail) return pane.replaceChildren(...(tab === 'companies' ? [emptyLine('Choose a company, or add one.')] : []))
  pane.innerHTML = { deals: dealHtml, complaints: complaintHtml, companies: companyHtml }[tab](t.detail)
}

/** By what is on show, which while another is loading is not yet what is picked. */
const draftKey = (tab = state.tab) => `${tab}:${state[tab].detail?.[NOUN[tab]].id}`

function draft(key, text) {
  if (text.trim()) drafts.set(key, text)
  else drafts.delete(key)
  markUnsaved()
}

const commentBox = (label) => `
  <div class="crm-row">
    <textarea id="comment" class="b-textcontrol b-scroll" spellcheck="false" maxlength="${state.tab === 'companies' ? 10000 : 4000}" aria-label="${label}" placeholder="What happened?">${esc(drafts.get(draftKey()))}</textarea>
    <button type="button" class="b-button" data-act="comment">Add</button>
  </div>`

const timelineHtml = (events) =>
  `<ul class="crm-notes">${events
    .map((e) =>
      e.kind === 'comment'
        ? `<li><div class="crm-meta"><b>${esc(e.author_name)}</b><span>${esc(when(e.created_at))}</span></div>${esc(e.body)}</li>`
        : `<li data-kind="change">${esc(e.body)} · <small>${esc(e.author_name)}, ${esc(when(e.created_at))}</small></li>`,
    )
    .join('')}</ul>`

const fact = (label, html) => (html ? `<dt>${label}</dt><dd>${html}</dd>` : '')

/** The customer, as a link once there is a company to link to. */
const customerHtml = (row) =>
  row.company_id
    ? `<button class="crm-link" data-open="companies" data-id="${row.company_id}">${esc(row.customer)}</button>`
    : `${esc(row.customer)} <button class="crm-link" data-act="adopt" title="Add ${esc(row.customer)}, and the contact, to Companies">Add to Companies</button>`

const contactHtml = (row) =>
  [row.contact_name, row.contact_email, row.contact_phone].filter(Boolean).map(esc).join('<br>')

const ownerHtml = (row) =>
  `<select class="b-select" data-set="owner_sub" aria-label="Owner">${options(ownerOptions(row), row.owner_sub ?? '')}</select>` +
  (row.owner_sub === state.me.sub ? '' : ' <button class="b-button" data-act="take">Take</button>')

const titleHtml = (title, sub) => `
  <div class="crm-row">
    <div><h1>${esc(title)}</h1><div class="crm-sub">${sub}</div></div>
    <button class="b-button b-button--tool" data-act="dismiss" title="Close" aria-label="Close details">✕</button>
  </div>`

/* --- the pipeline ------------------------------------------------------------ */

const sumHtml = (totals, key = 'value') => totals.map((t) => esc(money(t[key], t.currency))).join(' + ')

function perCurrency(totals) {
  const out = new Map()
  for (const t of totals) {
    const row = out.get(t.currency) ?? { currency: t.currency, value: 0, weighted: 0 }
    row.value += t.value
    row.weighted += t.weighted
    out.set(t.currency, row)
  }
  return [...out.values()]
}

/** Why a card wants looking at, if it does. */
const dealFlag = (d) =>
  d.next_overdue ? `Next step was due ${dayText(d.next_step_due)}` : d.stale ? `Quiet for ${distance(d.last_activity_at)}` : ''

function paintDeals(t) {
  list.className = t.view === 'open' ? 'crm-board b-scroll' : 'b-scroll'
  // A board is columns on the panel; a table is a list, in a well like the others.
  list.parentNode.className = t.view === 'open' ? '' : 'crm-well bevel-sunken'
  list.parentNode.style.display = t.view === 'open' ? 'contents' : ''
  if (t.list) list.innerHTML = dealsHtml(t)
}

function dealsHtml(t) {
  const all = perCurrency(t.totals)
  sum.innerHTML = all.length
    ? t.view === 'open'
      ? `${sumHtml(all)} open · <b title="Each deal’s value times how often its stage ends in a sale">${sumHtml(all, 'weighted')} expected</b>`
      : `${sumHtml(all)} ${t.view}`
    : ''
  if (t.view !== 'open') {
    if (!t.list.length) return `<p class="crm-empty">${t.q || t.owner ? 'Nothing matches.' : `No deals ${t.view} yet.`}</p>`
    return `<table class="b-table"><thead><tr><th>Deal</th><th>Value</th>${t.view === 'lost' ? '<th>Why</th>' : ''}<th>Owner</th><th>Closed</th></tr></thead><tbody>${t.list
      .map(
        (d) => `<tr tabindex="0" data-id="${d.id}" ${selectedAttr(t, d)}><td><b>${esc(d.title)}</b><br>${esc(d.customer)}</td>
          <td>${esc(money(d.value, d.currency))}</td>${t.view === 'lost' ? `<td>${esc(state.options.lostReasons[d.lost_reason] ?? d.lost_reason)}</td>` : ''}
          <td>${esc(d.owner_name ?? '')}</td><td>${esc(when(d.closed_at))}</td></tr>`,
      )
      .join('')}</tbody></table>`
  }
  return `${Object.entries(state.options.stages)
    .filter(([, s]) => s.open)
    .map(([id, s]) => {
      const totals = t.totals.filter((x) => x.stage === id)
      const count = totals.reduce((n, x) => n + x.count, 0)
      return `<div class="crm-col bevel-thin-sunken" data-stage="${id}"><h2>${esc(s.label)} (${count})</h2><div class="crm-sum">${sumHtml(totals)}</div>
        <div class="crm-cards b-scroll">${t.list
          .filter((d) => d.stage === id)
          .map((d) => {
            const flag = dealFlag(d)
            return `<div class="crm-card" role="button" tabindex="0" draggable="true" data-id="${d.id}" data-flag="${Boolean(flag)}" ${selectedAttr(t, d)}>
              <b>${esc(d.title)}</b>${esc(d.customer)}
              <div class="crm-foot"><span>${d.value ? esc(money(d.value, d.currency)) : ''}</span><span class="crm-sub" title="${esc(d.owner_name)}">${esc(d.owner_name ?? 'Nobody yet')}</span></div>
              ${flag ? `<span class="crm-flag">${esc(flag)}</span>` : ''}</div>`
          })
          .join('')}</div></div>`
    })
    .join('')}`
}

function dealHtml({ deal: d, events }) {
  const stages = state.options.stages
  const open = stages[d.stage]?.open
  return `${titleHtml(d.title, d.value ? `<b>${esc(money(d.value, d.currency))}</b>` : 'No value yet')}
    ${dealFlag(d) ? `<p class="crm-flag">${esc(dealFlag(d))}</p>` : ''}
    <dl class="crm-facts">
      ${fact('Stage', open
        ? `<select class="b-select" data-set="stage" aria-label="Stage">${options(pairs(stages).filter(([id]) => stages[id].open), d.stage)}</select>`
        : `<b>${esc(stages[d.stage]?.label)}</b> ${esc(when(d.closed_at))}`)}
      ${fact('Why', d.lost_reason && `${esc(state.options.lostReasons[d.lost_reason] ?? d.lost_reason)}${d.lost_note ? `<br>${esc(d.lost_note)}` : ''}`)}
      ${fact('From', customerHtml(d))}
      ${fact('Contact', contactHtml(d))}
      ${fact('Owner', ownerHtml(d))}
      ${fact('Next step', d.next_step && `${esc(d.next_step)}${d.next_step_due ? ` <span class="crm-sub">by ${esc(dayText(d.next_step_due))}</span>` : ''}`)}
      ${fact('Expected close', esc(dayText(d.expected_close)))}
      ${fact('Came from', esc(state.options.sources[d.source] ?? d.source))}
    </dl>
    ${d.description ? `<p class="crm-pre">${esc(d.description)}</p>` : ''}
    <div class="crm-acts">
      ${open ? '<button class="b-button" data-act="won">Won</button><button class="b-button" data-act="lost">Lost…</button>' : '<button class="b-button" data-act="reopen-deal">Reopen</button>'}
      <button class="b-button" data-act="edit-deal">Edit…</button>
      ${d.mayDelete ? '<button class="b-button" data-act="delete">Delete…</button>' : ''}
    </div>
    <h2>Timeline</h2>${commentBox('Comment')}${timelineHtml(events)}`
}

function dealFields(d, companies) {
  return [
    { name: 'title', label: 'What they want', required: true, value: d?.title },
    ...customerFields(d, companies),
    { name: 'value', label: 'Value', type: 'number', half: true, value: d?.value || '' },
    { name: 'currency', label: 'Currency', max: 3, half: true, required: true, value: d?.currency ?? state.deals.currency },
    { name: 'next_step', label: 'Next step', half: true, value: d?.next_step },
    { name: 'next_step_due', label: 'Due', type: 'date', half: true, value: d?.next_step_due },
    { name: 'source', label: 'Came from', half: true, options: pairs(state.options.sources), value: d?.source ?? 'other' },
    { name: 'expected_close', label: 'Expected close', type: 'date', half: true, value: d?.expected_close },
    { name: 'description', label: 'Details', type: 'textarea', max: 4000, value: d?.description },
  ]
}

/* --- complaints ---------------------------------------------------------------- */

const dueHtml = (c) => {
  if (c.resolved_at) return esc(when(c.resolved_at))
  const what = c.acknowledged_at ? 'Resolve' : 'Acknowledge'
  return c.overdue
    ? `<span class="crm-late">${what}: ${distance(c.next_due_at)} late</span>`
    : `${what} in ${distance(c.next_due_at)}`
}

function complaintsHtml(t) {
  if (!t.list.length) {
    return `<p class="crm-empty">${t.q || t.owner ? 'Nothing matches.' : t.view === 'open' ? 'No open complaints.' : `None ${t.view}.`}</p>`
  }
  const o = state.options
  return `<table class="b-table"><thead><tr><th>#</th><th>Complaint</th><th>Priority</th><th>Status</th><th>Owner</th><th>${t.view === 'open' ? 'Due' : 'Resolved'}</th></tr></thead><tbody>${t.list
    .map(
      (c) => `<tr tabindex="0" data-id="${c.id}" ${selectedAttr(t, c)}><td>${c.id}</td><td><b>${esc(c.subject)}</b><br>${esc(c.customer)}</td>
        <td>${esc(o.priorities[c.priority]?.label)}</td><td>${esc(o.statuses[c.status])}</td><td>${esc(c.owner_name ?? 'Nobody yet')}</td><td>${dueHtml(c)}</td></tr>`,
    )
    .join('')}</tbody></table>`
}

/** The button for each step the service says may come next. */
const STEP = {
  acknowledged: 'Acknowledge',
  investigating: 'Investigate',
  waiting: 'Waiting on Customer',
  resolved: 'Resolve…',
  closed: 'Close',
}

const isDone = (c) => c?.status === 'resolved' || c?.status === 'closed'
const stepLabel = (c, s) => (isDone(c) && s === 'investigating' ? 'Reopen…' : STEP[s] ?? state.options.statuses[s])

function complaintHtml({ complaint: c, events }) {
  const o = state.options
  const done = isDone(c)
  return `${titleHtml(c.subject, `Complaint #${c.id} · received ${esc(when(c.created_at))}${c.reopened ? ` · reopened ${plural(c.reopened, 'time')}` : ''}`)}
    <dl class="crm-facts">
      ${fact('Status', `<b>${esc(o.statuses[c.status])}</b>`)}
      ${fact(done ? 'Resolved' : 'Due', dueHtml(c))}
      ${fact('Priority', `<select class="b-select" data-set="priority" aria-label="Priority" ${done ? 'disabled' : ''}>${options(pairs(o.priorities), c.priority)}</select>`)}
      ${fact('Owner', ownerHtml(c))}
      ${fact('From', customerHtml(c))}
      ${fact('Contact', contactHtml(c))}
      ${fact('About', esc(o.categories[c.category]))}
      ${fact('Came in by', esc(o.channels[c.channel]))}
      ${fact('They want', esc(c.wanted))}
      ${fact('What was done', esc(c.resolution))}
      ${fact('Root cause', esc(c.root_cause))}
    </dl>
    ${c.description ? `<p class="crm-pre">${esc(c.description)}</p>` : ''}
    <div class="crm-acts">
      ${c.next
        .map((s) => `<button class="b-button" data-act="step" data-step="${s}">${esc(stepLabel(c, s))}</button>`)
        .join('')}
      <button class="b-button" data-act="edit-complaint">Edit…</button>
      ${c.mayDelete ? '<button class="b-button" data-act="delete">Delete…</button>' : ''}
    </div>
    <h2>Timeline</h2>${commentBox('Comment')}${timelineHtml(events)}`
}

function complaintFields(c, companies) {
  const o = state.options
  return [
    { name: 'subject', label: 'What is wrong', required: true, value: c?.subject },
    ...customerFields(c, companies),
    ...(c ? [] : [{ name: 'priority', label: 'Priority', half: true, options: pairs(o.priorities), value: 'normal' }]),
    { name: 'category', label: 'About', half: true, options: pairs(o.categories), value: c?.category ?? 'other' },
    { name: 'channel', label: 'Came in by', half: true, options: pairs(o.channels), value: c?.channel ?? 'other' },
    { name: 'wanted', label: 'What would put it right for them', max: 1000, value: c?.wanted },
    { name: 'description', label: 'Details', type: 'textarea', max: 4000, value: c?.description },
    ...(c ? [{ name: 'root_cause', label: 'Root cause', max: 1000, value: c.root_cause }] : []),
  ]
}

async function step(c, next) {
  if (next === 'resolved') {
    await sheet(`Resolve #${c.id}`, [
      { name: 'resolution', label: 'What was done', type: 'textarea', max: 3500, required: true },
      { name: 'root_cause', label: 'Root cause, if you know it', max: 1000, value: c.root_cause },
    ], 'Resolve', (out) => patch('complaints', c.id, { status: next, ...out }))
  } else if (next === 'investigating' && isDone(c)) {
    await sheet(`Reopen #${c.id}`, [{ name: 'reason', label: 'Why', max: 1000, required: true }], 'Reopen', (out) =>
      patch('complaints', c.id, { status: next, ...out }),
    )
  } else {
    await patch('complaints', c.id, { status: next })
  }
}

/* --- companies ------------------------------------------------------------------ */

const companyItem = (c) => ({
  id: c.id,
  label: [c.name, el('small', { class: 'crm-sub' }, `${plural(c.contacts, 'contact')}${c.last_note ? ` · noted ${when(c.last_note)}` : ''}`)],
})

/** One company's deals or complaints: a line each, opening the thing itself. */
const linesHtml = (tab, rows, line) =>
  rows.length
    ? `<table class="b-table"><tbody>${rows
        .map((r) => `<tr><td><button class="crm-link" data-open="${tab}" data-id="${r.id}">${esc(r.title ?? r.subject)}</button></td>${line(r)}</tr>`)
        .join('')}</tbody></table>`
    : '<p class="crm-sub">None.</p>'

/** A long list is cut short to fit one answer; say so, or the rest looks lost. */
const cutHtml = (rows, total) =>
  total > rows.length ? `<p class="crm-sub">Showing ${rows.length} of ${total}.</p>` : ''

function companyHtml({ company, contacts, notes, deals, complaints, totals = {} }) {
  const o = state.options
  return `
    <div class="crm-row">
      <div>
        <h1>${esc(company.name)}</h1>
        <div class="crm-sub">${company.website ? esc(company.website) : 'No website'}</div>
      </div>
      <button class="b-button" data-act="edit-company">Edit…</button>
      ${company.mayDelete ? '<button class="b-button" data-act="delete">Delete…</button>' : ''}
    </div>

    <h2>Contacts</h2>
    ${
      contacts.length
        ? `<table class="b-table"><tbody>${contacts
            .map(
              (c) =>
                `<tr data-contact="${c.id}"><td><b>${esc(c.name)}</b>${c.title ? `<br><span class="crm-sub">${esc(c.title)}</span>` : ''}</td>` +
                `<td>${esc(c.email)}</td><td>${esc(c.phone)}</td>` +
                `<td class="crm-ends"><button class="b-button b-button--tool" data-act="edit-contact" data-id="${c.id}">Edit…</button>` +
                `${c.mayDelete ? ` <button class="b-button b-button--tool" data-act="delete-contact" data-id="${c.id}" title="Remove" aria-label="Remove ${esc(c.name)}">✕</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table>`
        : '<p class="crm-sub">Nobody yet.</p>'
    }
    ${cutHtml(contacts, totals.contacts)}
    <p><button class="b-button" data-act="add-contact">Add Contact…</button></p>

    <h2>Deals</h2>
    ${linesHtml('deals', deals, (d) => `<td>${esc(o.stages[d.stage]?.label)}</td><td>${esc(money(d.value, d.currency))}</td>`)}
    ${cutHtml(deals, totals.deals)}
    <p><button class="b-button" data-act="new-deal-here">New Deal…</button></p>

    <h2>Complaints</h2>
    ${linesHtml('complaints', complaints, (c) => `<td>${esc(o.statuses[c.status])}</td><td>${dueHtml(c)}</td>`)}
    ${cutHtml(complaints, totals.complaints)}
    <p><button class="b-button" data-act="new-complaint-here">New Complaint…</button></p>

    <h2>Notes</h2>${commentBox('Note')}
    <ul class="crm-notes">${notes
      .map(
        (n) =>
          `<li data-note="${n.id}"><div class="crm-meta"><b>${esc(n.author_name)}</b><span>${esc(when(n.created_at))}</span>` +
          `<span class="b-spacer"></span>${n.mayDelete ? `<button class="b-button b-button--tool" data-act="delete-note" data-id="${n.id}" title="Delete" aria-label="Delete this note">✕</button>` : ''}</div>${esc(n.body)}</li>`,
      )
      .join('')}</ul>${cutHtml(notes, totals.notes)}`
}

const contactFields = (c) => [
  { name: 'name', label: 'Name', required: true, value: c?.name },
  { name: 'title', label: 'Title', value: c?.title },
  { name: 'email', label: 'Email', max: 320, value: c?.email },
  { name: 'phone', label: 'Phone', max: 50, value: c?.phone },
]
const companyFields = (c) => [
  { name: 'name', label: 'Name', required: true, value: c?.name },
  { name: 'website', label: 'Website', max: 500, value: c?.website },
]

/* --- adding ------------------------------------------------------------------------ */

/** Add a deal or a complaint, from its own tab or a company's page (`from`). */
async function create(tab, from) {
  const companies = await allCompanies()
  const fields = (tab === 'deals' ? dealFields : complaintFields)(null, companies)
  if (from) fields.find((f) => f.name === 'customer').value = from.name
  fields.push({ name: 'owner_sub', label: 'Owner', half: true, options: ownerOptions(), value: '' })
  const made = await sheet(tab === 'deals' ? 'New deal' : 'New complaint', fields, 'Add', async (out) =>
    api('POST', tab, from && out.customer === from.name ? { ...out, company_id: from.id } : linkCustomer(out, companies)),
  )
  if (!made) return
  // A filter that would hide what was just added is a filter in the way.
  Object.assign(state[tab], { view: 'open', owner: '', q: '' })
  Object.assign(state[tab], { selected: String(made[NOUN[tab]].id), detail: made })
  show(tab)
}

async function edit(tab, makeFields) {
  const row = state[tab].detail[NOUN[tab]]
  const companies = await allCompanies()
  const fields = makeFields(row, companies)
  await sheet(`Edit ${NOUN[tab]}`, fields, 'Save', async (out) => {
    const changes = linkCustomer(changedFrom(fields, out), companies)
    if (Object.keys(changes).length) await patch(tab, row.id, changes)
  })
}

async function confirm(text, label, kind = 'warn') {
  return (await bw.alert(text, kind, ['Cancel', label])) === 1
}

/* --- what every button and menu item does -------------------------------------------------------- */

const ACTIONS = {
  /** In the tab named, whichever is showing. */
  add: ({ step: tab }) => (tab === 'companies' ? ACTIONS['new-company']() : create(tab)),
  new: () => (state.tab === 'companies' ? ACTIONS['new-company']() : create(state.tab)),
  dismiss: () => {
    Object.assign(state[state.tab], { selected: null, detail: null })
    markSelected(state.tab)
    paintDetail(state.tab)
  },
  take: ({ tab, row }) => patch(tab, row.id, { owner_sub: state.me.sub }),
  comment: async ({ tab, row }) => {
    const key = draftKey(tab)
    const body = drafts.get(key) ?? ''
    if (!body.trim()) return $('#comment').focus()
    const answer = await api('POST', `${tab}/${row.id}/${tab === 'companies' ? 'notes' : 'comments'}`, { body })
    // Unless more was typed while it was on its way.
    if (drafts.get(key) === body) draft(key, '')
    if (tab === 'companies') await select(tab, row.id)
    else if (state[tab].selected === String(row.id)) {
      state[tab].detail = answer
      paintDetail(tab)
    }
    await reload(tab)
  },
  adopt: async ({ tab, row }) => {
    state[tab].detail = await api('POST', `${tab}/${row.id}/company`)
    paintDetail(tab)
    await reload(tab)
  },
  /** The company something is from. */
  company: ({ row }) => open('companies', row.company_id),
  write: () => $('#comment')?.focus(),
  move: async ({ row, step: stage }) => { if (row.stage !== stage) await patch('deals', row.id, { stage }) },
  priority: async ({ row, step: priority }) => { if (row.priority !== priority) await patch('complaints', row.id, { priority }) },
  delete: async ({ tab, row }) => {
    const what = {
      deals: `Delete “${row.title}” and its timeline, for everyone?`,
      complaints: `Delete complaint #${row.id} and its timeline, for everyone?\n\nResolving it keeps the record.`,
      companies: `Delete ${row.name}, with its contacts and notes, for everyone?\n\nIts deals and complaints are kept.`,
    }[tab]
    if (!(await confirm(what, 'Delete', 'stop'))) return
    await api('DELETE', `${tab}/${row.id}`)
    draft(`${tab}:${row.id}`, '')
    if (state[tab].selected === String(row.id)) Object.assign(state[tab], { selected: null, detail: null })
    paintDetail(tab)
    await reload(tab)
  },

  won: ({ row }) => patch('deals', row.id, { stage: 'won' }),
  lost: ({ row }) =>
    sheet(`Lose “${row.title}”`, [
      { name: 'lost_reason', label: 'Why', required: true, options: [['', 'Choose…'], ...pairs(state.options.lostReasons)] },
      { name: 'lost_note', label: 'Anything to add', max: 1000 },
    ], 'Lost', (out) => patch('deals', row.id, { stage: 'lost', ...out })),
  'reopen-deal': ({ row }) => patch('deals', row.id, { stage: 'negotiation' }),
  'edit-deal': () => edit('deals', dealFields),

  step: ({ row, step: next }) => step(row, next),
  'edit-complaint': () => edit('complaints', complaintFields),

  'new-company': async () => {
    const made = await sheet('New company', companyFields(), 'Add', (out) => api('POST', 'companies', out))
    if (!made) return
    state.companies.q = ''
    show('companies')
    await select('companies', made.company.id)
  },
  'edit-company': async ({ row }) => {
    if (!(await sheet('Edit company', companyFields(row), 'Save', (out) => api('PATCH', `companies/${row.id}`, out)))) return
    await Promise.all([select('companies', row.id), reload('companies')])
  },
  'add-contact': async ({ row }) => {
    const title = `New contact at ${row.name}`
    if (!(await sheet(title, contactFields(), 'Add', (out) => api('POST', `companies/${row.id}/contacts`, out)))) return
    await Promise.all([select('companies', row.id), reload('companies')])
  },
  'edit-contact': async ({ row, id }) => {
    const contact = state.companies.detail.contacts.find((c) => String(c.id) === id)
    const save = (out) => api('PATCH', `contacts/${contact.id}`, out)
    if (await sheet('Edit contact', contactFields(contact), 'Save', save)) await select('companies', row.id)
  },
  'delete-contact': async ({ row, id }) => {
    if (!(await confirm('Remove this contact?', 'Remove'))) return
    await api('DELETE', `contacts/${id}`)
    await Promise.all([select('companies', row.id), reload('companies')])
  },
  'delete-note': async ({ row, id }) => {
    if (!(await confirm('Delete this note?', 'Delete'))) return
    await api('DELETE', `notes/${id}`)
    await select('companies', row.id)
  },
  'new-deal-here': ({ row }) => create('deals', row),
  'new-complaint-here': ({ row }) => create('complaints', row),
}

/** One at a time: a second click on *Add* while the first is in flight is not a second note. */
let busy = false
async function act(name, { row, ...given } = {}) {
  if (busy) return
  busy = true
  const tab = state.tab
  try {
    await ACTIONS[name]({ tab, row: row ?? state[tab].detail?.[NOUN[tab]], ...given })
  } finally {
    busy = false
  }
}

function refresh() {
  go(
    (async () => {
      if (!state.options) return start()
      const { tab } = state
      await Promise.all([reload(tab), state[tab].selected ? select(tab, state[tab].selected) : null])
    })(),
  )
}

/** From the toolbar or the View menu, and shown in both. */
function setFilter(key, value) {
  const { tab } = state
  state[tab][key] = value
  filters[key].value = value
  syncMenus()
  go(reload(tab))
}

let searchTimer = 0
function search(text) {
  const { tab } = state
  state[tab].q = text.trim()
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => go(reload(tab)), 250)
}

/* --- menus -------------------------------------------------------------------------- */

/**
 * Everything that can be done to one deal, complaint or company: the menu named
 * after it, and what a right-click offers. Without a `row` nothing is picked,
 * and the same commands are there but off. What may come next, and who may
 * delete, is what the service said of this row.
 */
function commands(tab, row) {
  const item = (label, name, more = {}) => {
    const { step: to, ...rest } = more
    return { label, ...rest, disabled: !row || !!more.disabled, onSelect: () => go(act(name, { row: row ?? undefined, step: to })) }
  }
  const line = { separator: true }
  const o = state.options
  const ends = [
    item(tab === 'companies' ? 'Write a Note' : 'Write a Comment', 'write', { shortcut: 'Alt+M' }),
    line,
    item('Delete…', 'delete', { shortcut: 'Del', disabled: !row?.mayDelete }),
  ]
  const edit = (name) => item('Edit…', name, { shortcut: 'Alt+E' })
  if (tab === 'companies') {
    return [
      edit('edit-company'),
      item('New Contact…', 'add-contact'),
      item('New Deal Here…', 'new-deal-here'),
      item('New Complaint Here…', 'new-complaint-here'),
      ...ends,
    ]
  }
  const people = [
    item('Assign to Me', 'take', { disabled: row?.owner_sub === state.me?.sub }),
    row && !row.company_id ? item('Add to Companies', 'adopt') : item('Show Company', 'company'),
  ]
  if (tab === 'deals') {
    const open = !row || o?.stages[row.stage]?.open
    return [
      edit('edit-deal'),
      ...people,
      line,
      ...Object.entries(o?.stages ?? {})
        .filter(([, s]) => s.open)
        .map(([id, s]) => item(`Move to ${s.label}`, 'move', { step: id, checked: row?.stage === id, disabled: !open })),
      line,
      ...(open ? [item('Won', 'won'), item('Lost…', 'lost')] : [item('Reopen', 'reopen-deal')]),
      line,
      ...ends,
    ]
  }
  const done = isDone(row)
  return [
    edit('edit-complaint'),
    ...people,
    line,
    ...(row?.next ?? []).map((s) => item(stepLabel(row, s), 'step', { step: s })),
    ...(row?.next?.length ? [line] : []),
    ...Object.entries(o?.priorities ?? {}).map(([id, p]) =>
      item(`Priority: ${p.label}`, 'priority', { step: id, checked: row?.priority === id, disabled: done }),
    ),
    line,
    ...ends,
  ]
}

const newItem = (tab, more) => ({ label: NEW[tab], disabled: !state.options, onSelect: () => go(act('add', { step: tab })), ...more })

/** Told to the desktop only when something in them reads differently. */
let menusShown = ''
function syncMenus() {
  const { tab } = state
  const t = state[tab]
  const ready = !!state.options
  const filter = (key, of) =>
    of.map(([value, label]) => ({ label, checked: t[key] === value, disabled: !ready, onSelect: () => setFilter(key, value) }))
  const menus = [
    {
      title: 'File',
      items: [
        newItem('deals', { shortcut: 'Alt+N' }),
        newItem('complaints', { shortcut: 'Alt+Shift+N' }),
        newItem('companies', { shortcut: 'Alt+Shift+C' }),
        { separator: true },
        { label: 'Refresh', shortcut: 'Alt+R', onSelect: refresh },
        { separator: true },
        { label: 'Close', shortcut: 'Alt+W', onSelect: () => bw.close() },
      ],
    },
    { title: { deals: 'Deal', complaints: 'Complaint', companies: 'Company' }[tab], items: commands(tab, current(tab)) },
    {
      title: 'View',
      items: [
        ...Object.entries(TABS).map(([id, label], i) => ({
          label, shortcut: `Alt+${i + 1}`, checked: id === tab, disabled: !ready, onSelect: () => id !== state.tab && show(id),
        })),
        { separator: true },
        ...(VIEWS[tab] ? [...filter('view', VIEWS[tab]), { separator: true }, ...filter('owner', OWNERS), { separator: true }] : []),
        { label: 'Search', shortcut: 'Alt+F', disabled: !ready, onSelect: () => filters.q.select() },
        { label: 'Hide Details', disabled: tab === 'companies' || !t.detail, onSelect: () => go(act('dismiss')) },
      ],
    },
  ]
  // The row is part of it: an item acts on the row it was made for.
  const now = JSON.stringify([tab, current(tab), menus])
  if (now === menusShown) return
  menusShown = now
  void bw.setMenus(menus)
}

/** The id of what is under the pointer in the list. */
function rowAt(target) {
  if (state.tab !== 'companies') return target.closest('[data-id]')?.dataset.id
  const at = [...list.children].indexOf(target.closest('.b-list-item'))
  return at < 0 ? undefined : String(state.companies.list[at].id)
}

main.addEventListener('contextmenu', (e) => {
  if (!state.options) return
  if (list.contains(e.target)) {
    e.preventDefault()
    const { tab } = state
    const id = rowAt(e.target)
    const at = { clientX: e.clientX, clientY: e.clientY }
    if (!id) return void bw.popupMenu([newItem(tab), { separator: true }, { label: 'Refresh', onSelect: refresh }], at)
    // What may be done to it is in its details, so those come first.
    return go(
      select(tab, id).then(() => {
        const row = current(tab)
        if (row && String(row.id) === id && state.tab === tab) return bw.popupMenu(commands(tab, row), at)
      }),
    )
  }
  // Text picked out in the details is there to be copied, which only the browser's own menu can do.
  if (String(getSelection())) return
  const contact = e.target.closest('[data-contact]')
  const note = e.target.closest('[data-note]')
  const { contacts = [], notes = [] } = state.companies.detail ?? {}
  if (contact) {
    const id = contact.dataset.contact
    const own = contacts.find((c) => String(c.id) === id)
    void bw.popupMenu([
      { label: 'Edit…', onSelect: () => go(act('edit-contact', { id })) },
      { label: 'Remove…', disabled: !own?.mayDelete, onSelect: () => go(act('delete-contact', { id })) },
    ], e)
  } else if (note && notes.find((n) => String(n.id) === note.dataset.note)?.mayDelete) {
    void bw.popupMenu([{ label: 'Delete Note…', onSelect: () => go(act('delete-note', { id: note.dataset.note })) }], e)
  }
})

/* --- the mouse and the keyboard ------------------------------------------------------ */

main.addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  if (btn?.dataset.open) return go(open(btn.dataset.open, btn.dataset.id))
  if (btn?.dataset.act) return go(act(btn.dataset.act, { id: btn.dataset.id, step: btn.dataset.step }))
  // The company list is a widget, and says for itself what was picked.
  const row = state.tab !== 'companies' && list?.contains(e.target) && e.target.closest('[data-id]')
  if (row) go(select(state.tab, row.dataset.id))
})

main.addEventListener('keydown', (e) => {
  if (e.altKey || state.tab === 'companies' || !list?.contains(e.target) || !e.target.matches('[data-id]')) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    go(select(state.tab, e.target.dataset.id))
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault()
    const rows = [...list.querySelectorAll('[data-id]')]
    rows[rows.indexOf(e.target) + (e.key === 'ArrowUp' ? -1 : 1)]?.focus()
  } else if (e.key === 'Delete' && e.target.dataset.id !== state[state.tab].selected) {
    // The menu's Del is for what is picked, and the keyboard can be on another.
    e.preventDefault()
    const { tab } = state
    const { id } = e.target.dataset
    go(
      select(tab, id).then(() => {
        const row = current(tab)
        if (row && String(row.id) === id && row.mayDelete) return act('delete', { row })
      }),
    )
  }
})

main.addEventListener('input', (e) => {
  if (e.target.id === 'comment') draft(draftKey(), e.target.value)
})

main.addEventListener('change', (e) => {
  const { tab } = state
  const { set } = e.target.dataset
  if (!set) return
  // Refused: put the menu back to what is true.
  go(patch(tab, state[tab].detail[NOUN[tab]].id, { [set]: e.target.value }).catch(() => paintDetail(tab)))
})

/* --- dragging a deal along the board ------------------------------------------------ */

// The Stage menu in the detail pane and *Move to…* in the Deal menu do the same, for a keyboard or a touch
// screen, where the browser's own drag and drop never starts.
let dragged = null
const column = (e) => (dragged ? e.target.closest?.('.crm-col') : null)

main.addEventListener('dragstart', (e) => {
  const card = e.target.closest?.('.crm-card')
  if (!card) return
  dragged = card.dataset.id
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData('text/plain', dragged)
})
main.addEventListener('dragend', () => {
  dragged = null
  for (const c of document.querySelectorAll('.crm-col')) delete c.dataset.over
})
main.addEventListener('dragover', (e) => {
  const over = column(e)
  if (over) e.preventDefault()
  for (const c of document.querySelectorAll('.crm-col')) {
    if (c === over) c.dataset.over = 'true'
    else delete c.dataset.over
  }
})
main.addEventListener('drop', (e) => {
  const over = column(e)
  if (!over) return
  e.preventDefault()
  const deal = state.deals.list.find((d) => String(d.id) === dragged)
  if (deal && deal.stage !== over.dataset.stage) go(moveTo(deal, over.dataset.stage))
})

/** Against the version on the card, which is the one the person was looking at. */
async function moveTo(deal, stage) {
  try {
    const detail = await api('PATCH', `deals/${deal.id}`, { version: deal.version, stage })
    if (state.deals.selected === String(deal.id)) {
      state.deals.detail = detail
      paintDetail('deals')
    }
  } catch (err) {
    await reload('deals')
    throw err
  }
  await reload('deals')
}

/* --- start ---------------------------------------------------------------- */

async function start() {
  try {
    state.me = await api('GET', 'me')
    whoami.textContent = `Signed in as ${state.me.displayName}`
    state.options = await bw.api.json('GET', 'options').catch((err) => {
      // Only a service rolled back to before 1.1 has no such path.
      throw err.status === 404
        ? new Error("The CRM's service is an older version than this window. Ask your administrator to update it from Coffee Shop.")
        : err
    })
  } catch (err) {
    main.replaceChildren(el('div', { class: 'crm-empty crm-refused' }, el('p', null, explain(err)), ui.button('Try Again', refresh)))
    throw err
  }
  show(state.tab)
}

syncMenus()
go(start())
