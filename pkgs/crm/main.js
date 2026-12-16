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
 * Nothing here refreshes on a timer. Every call counts as the user being
 * active, so a window polling in the background would keep a session alive
 * that the server is meant to end when nobody is there.
 */

const style = document.createElement('style')
style.textContent = `
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: #d8d8d8; color: #000;
       font: 12px/15px "Segoe UI", system-ui, sans-serif; }
.crm { display: flex; flex-direction: column; height: 100%; }
.crm-tabs { display: flex; align-items: flex-end; gap: 2px; padding: 6px 6px 0; box-shadow: inset 0 -1px 0 #8a8a8a; }
.crm-tabs button[role=tab] { border-radius: 5px 5px 0 0; border-bottom-color: #8a8a8a; padding: 3px 12px; background: #c6c6c6; }
.crm-tabs button[aria-selected=true] { background: #d8d8d8; border-bottom-color: #d8d8d8; font-weight: 600; }
.crm-tabs .crm-who { align-self: center; padding: 0 6px 4px; }
.crm-tabs #refresh { margin-bottom: 4px; }
.crm-badge { display: inline-block; min-width: 16px; padding: 0 4px; margin-left: 5px; border-radius: 8px;
  background: #b3261e; color: #fff; font-size: 10px; line-height: 14px; text-align: center; font-weight: 600; }
.crm-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px; }
.crm-bar input[type=search] { width: 170px; }
.crm-gap { flex: 1 1 auto; }
button { font: inherit; white-space: nowrap; padding: 2px 10px; background: #d8d8d8; color: #000;
  border: 1px solid #6e6e6e; border-radius: 3px;
  box-shadow: inset 1px 1px 0 #fff, inset -1px -1px 0 #a8a8a8; }
button:active { box-shadow: inset 1px 1px 0 #a8a8a8, inset -1px -1px 0 #fff; }
button:disabled { color: #8a8a8a; }
button.crm-link { white-space: normal; border: none; box-shadow: none; background: none; padding: 0 2px; color: #24478f; text-align: left; }
button.crm-link:hover { text-decoration: underline; }
button.crm-x { border: none; box-shadow: none; background: none; padding: 0 3px; color: #4a4a4a; }
input, textarea, select { font: inherit; padding: 3px 5px; background: #fff; color: #000;
  border: 1px solid #6e6e6e; box-shadow: inset 1px 1px 0 #a8a8a8; }
select { padding: 2px; }
textarea { resize: vertical; width: 100%; min-height: 48px; }
:focus-visible { outline: 2px solid #0000e5; outline-offset: -1px; }
.crm-main { flex: 1 1 auto; min-height: 0; display: flex; gap: 8px; padding: 0 8px 8px; position: relative; }
.crm-well { flex: 1 1 auto; min-width: 0; overflow: auto; background: #fff; border: 1px solid #6e6e6e;
  box-shadow: inset 1px 1px 0 #a8a8a8; }
.crm-companies { flex: 0 0 220px; }
.crm-item { padding: 4px 6px; cursor: default; border-bottom: 1px solid #eee; }
.crm-item small { display: block; color: #5a5a5a; }
.crm-item[aria-selected=true], .crm-table tr[aria-selected=true] { background: #aab8d6; }

.crm-board { flex: 1 1 auto; min-width: 0; display: flex; gap: 6px; overflow-x: auto; }
.crm-col { flex: 1 0 150px; display: flex; flex-direction: column; min-height: 0; background: #c6c6c6;
  box-shadow: inset 1px 1px 0 #a8a8a8, inset -1px -1px 0 #fff; }
.crm-col[data-over=true] { background: #aab8d6; }
.crm-col h2 { margin: 0; padding: 5px 6px 0; font-size: 12px; }
.crm-col-sum { padding: 0 6px 5px; color: #4a4a4a; font-size: 11px; min-height: 20px; }
.crm-cards { flex: 1 1 auto; overflow-y: auto; padding: 0 5px 5px; }
.crm-card { display: block; margin-bottom: 5px; padding: 5px 6px; background: #f4f4f4; border: 1px solid #8a8a8a;
  border-left: 4px solid #8a8a8a; cursor: grab; box-shadow: inset 1px 1px 0 #fff; overflow-wrap: anywhere; }
.crm-card[aria-selected=true] { background: #dbe3f4; border-color: #24478f; }
.crm-card[data-flag=true] { border-left-color: #c77700; }
.crm-card b { display: block; }
.crm-card .crm-foot { display: flex; justify-content: space-between; gap: 6px; margin-top: 3px; }
.crm-foot span:first-child { white-space: nowrap; }
.crm-flag { color: #8a4b00; font-weight: 600; }
.crm-late { color: #b3261e; font-weight: 600; }

.crm-table { width: 100%; border-collapse: collapse; }
.crm-table th { position: sticky; top: 0; background: #e0e0e0; text-align: left; font-weight: 600; padding: 3px 6px;
  border-bottom: 1px solid #a8a8a8; white-space: nowrap; }
.crm-table td { padding: 4px 6px; border-bottom: 1px solid #eee; vertical-align: top; overflow-wrap: anywhere; }
.crm-table tbody tr { cursor: default; }

.crm-detail { flex: 1 1 auto; min-width: 0; overflow: auto; padding: 8px 10px; background: #e8e8e8;
  box-shadow: inset 1px 1px 0 #a8a8a8, inset -1px -1px 0 #fff; overflow-wrap: anywhere; }
.crm-side { flex: 0 0 320px; }
.crm-side[hidden] { display: none; }
.crm-detail h1 { margin: 0 0 2px; font-size: 15px; line-height: 18px; }
.crm-detail h2 { margin: 14px 0 6px; font-size: 12px; text-transform: uppercase; color: #4a4a4a; letter-spacing: .04em; }
.crm-facts { display: grid; grid-template-columns: auto 1fr; gap: 3px 10px; margin: 10px 0 0; align-items: center; }
.crm-facts dt { color: #4a4a4a; }
.crm-facts dd { margin: 0; min-width: 0; }
.crm-acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.crm-pre { white-space: pre-wrap; margin: 8px 0 0; }
.crm-sub { color: #4a4a4a; }
.crm-contacts { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #c0c0c0; }
.crm-contacts td { padding: 3px 6px; border-bottom: 1px solid #eee; vertical-align: top; }
.crm-contacts td:last-child { white-space: nowrap; text-align: right; }
.crm-notes { margin: 8px 0 0; padding: 0; list-style: none; }
.crm-notes li { margin: 0 0 6px; padding: 6px 8px; background: #fff; border: 1px solid #c0c0c0; white-space: pre-wrap; }
.crm-notes li[data-kind=change] { background: none; border: none; padding: 1px 2px; color: #4a4a4a; }
.crm-notes .crm-meta { display: flex; gap: 6px; color: #5a5a5a; font-size: 11px; margin-bottom: 2px; white-space: normal; }
.crm-empty { color: #5a5a5a; padding: 20px; text-align: center; }
.crm-row { display: flex; gap: 6px; align-items: flex-start; }
.crm-status { flex: none; padding: 4px 8px; box-shadow: inset 0 1px 0 #a8a8a8; color: #4a4a4a; }
.crm-status[data-bad=true] { color: #b3261e; font-weight: 600; }

.crm-modal { position: fixed; inset: 0; background: rgba(0,0,0,.3); padding: 10px;
             display: flex; align-items: center; justify-content: center; }
.crm-modal[hidden] { display: none; }
.crm-sheet { width: 420px; max-width: 100%; max-height: 100%; overflow: auto; padding: 12px; background: #d8d8d8;
             border: 1px solid #6e6e6e; box-shadow: inset 1px 1px 0 #fff, 2px 2px 6px rgba(0,0,0,.3); }
.crm-sheet h2 { margin: 0 0 8px; font-size: 12px; }
.crm-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.crm-fields label { grid-column: span 2; }
.crm-fields label.crm-half { grid-column: span 1; }
.crm-fields input, .crm-fields select, .crm-fields textarea { display: block; width: 100%; margin-top: 2px; }
.crm-error { min-height: 15px; margin: 8px 0; color: #b3261e; }
.crm-sheet-buttons { display: flex; justify-content: flex-end; gap: 6px; }

@media (max-width: 680px) {
  .crm-who { display: none; }
  .crm-side { position: absolute; inset: 0 8px 8px; }
  .crm-companies { flex-basis: 150px; }
}`
document.head.appendChild(style)

document.body.innerHTML = `
<div class="crm" id="crm">
  <div class="crm-tabs" role="tablist">
    <button role="tab" data-tab="deals">Pipeline<span id="badge-deals"></span></button>
    <button role="tab" data-tab="complaints">Complaints<span id="badge-complaints"></span></button>
    <button role="tab" data-tab="companies">Companies</button>
    <span class="crm-gap"></span>
    <span id="me" class="crm-sub crm-who"></span>
    <button id="refresh">Refresh</button>
  </div>
  <div id="bar" class="crm-bar"></div>
  <div id="main" class="crm-main"></div>
  <div id="status" class="crm-status" role="status">Connecting…</div>
</div>
<div id="modal" class="crm-modal" hidden>
  <div id="sheet" class="crm-sheet" role="dialog" aria-modal="true"></div>
</div>`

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

/** What a tab calls one of its things, and where the thing is in a detail answer. */
const NOUN = { deals: 'deal', complaints: 'complaint', companies: 'company' }

function status(text, bad = false) {
  $('#status').textContent = text
  $('#status').dataset.bad = String(bad)
}

const explain = (err) =>
  err.status === 503
    ? "The CRM's service is not running. Ask your administrator to deploy it from Coffee Shop."
    : err.message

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

/*
 * No <form> anywhere in this file: the frame is sandboxed without
 * allow-forms, and there the browser blocks a submission *before* firing
 * the submit event, so an onsubmit handler never runs at all. Buttons and
 * Enter are wired by hand instead.
 */

function control(f) {
  const attrs = `name="${f.name}" ${f.required ? 'required' : ''}`
  const value = f.value ?? ''
  if (f.options) {
    return `<select ${attrs}>${f.options
      .map(([v, label]) => `<option value="${esc(v)}" ${String(v) === String(value) ? 'selected' : ''}>${esc(label)}</option>`)
      .join('')}</select>`
  }
  if (f.type === 'textarea') return `<textarea ${attrs} maxlength="${f.max}">${esc(value)}</textarea>`
  const list = f.suggest ? `list="suggest-${f.name}"` : ''
  return (
    `<input ${attrs} type="${f.type ?? 'text'}" ${list} ${f.type === 'number' ? 'min="0" step="any"' : `maxlength="${f.max ?? 200}"`} value="${esc(value)}">` +
    (f.suggest ? `<datalist id="suggest-${f.name}">${f.suggest.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>` : '')
  )
}

/**
 * Ask for some fields and hand them to `submit`. The sheet stays up until that
 * succeeds, so a refusal costs nobody what they typed. Resolves what `submit`
 * returned, or null when cancelled.
 */
function sheet(title, fields, submitLabel, submit) {
  return new Promise((resolve) => {
    const box = $('#sheet')
    const before = document.activeElement
    box.setAttribute('aria-label', title)
    box.innerHTML =
      `<h2>${esc(title)}</h2><div class="crm-fields">` +
      fields.map((f) => `<label class="${f.half ? 'crm-half' : ''}">${esc(f.label)}${control(f)}</label>`).join('') +
      `</div><div class="crm-error" role="alert"></div>
       <div class="crm-sheet-buttons"><button type="button" data-cancel>Cancel</button><button type="button" data-submit>${esc(submitLabel)}</button></div>`
    const ok = box.querySelector('[data-submit]')
    const fail = (text) => {
      box.querySelector('.crm-error').textContent = text
    }
    const done = (value) => {
      $('#modal').hidden = true
      $('#crm').inert = false
      box.onkeydown = null
      if (before?.isConnected) before.focus()
      resolve(value)
    }
    const send = async () => {
      if (ok.disabled) return
      const out = {}
      for (const f of fields) {
        const input = box.querySelector(`[name="${f.name}"]`)
        if (f.required && !input.value.trim()) {
          fail(`${f.label} is required.`)
          input.focus()
          return
        }
        // A half-typed date or number reads back as '', which would save as nothing.
        if (input.validity.badInput) {
          fail(`${f.label} is not finished.`)
          input.focus()
          return
        }
        out[f.name] = input.value
      }
      ok.disabled = true
      fail('')
      try {
        done((await submit(out)) ?? true)
      } catch (err) {
        fail(explain(err))
        ok.disabled = false
      }
    }
    box.querySelector('[data-cancel]').onclick = () => done(null)
    ok.onclick = send
    box.onkeydown = (e) => {
      if (e.key === 'Escape') done(null)
      else if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
        e.preventDefault()
        void send()
      }
    }
    $('#crm').inert = true
    $('#modal').hidden = false
    box.querySelector('input, select, textarea')?.focus()
  })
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
    t.detail = await bw.api.json('PATCH', `${tab}/${id}`, { version: t.detail[NOUN[tab]].version, ...changes })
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
  $(`#badge-${tab}`).innerHTML = n ? `<span class="crm-badge" title="${esc(title)}">${n}</span>` : ''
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
const NEW = { deals: 'New Deal…', complaints: 'New Complaint…', companies: 'New Company…' }

const options = (list, value) =>
  list.map(([v, label]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(label)}</option>`).join('')

function show(tab) {
  state.tab = tab
  const t = state[tab]
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab))
  $('#bar').innerHTML =
    `<button data-act="new">${NEW[tab]}</button>` +
    (VIEWS[tab]
      ? `<select data-filter="view" aria-label="Show">${options(VIEWS[tab], t.view)}</select>
         <select data-filter="owner" aria-label="Whose">${options([['', 'Everyone’s'], ['me', 'Mine'], ['none', 'Nobody’s yet']], t.owner)}</select>`
      : '') +
    `<input type="search" data-filter="q" placeholder="Search…" aria-label="Search ${tab}" value="${esc(t.q)}">
     <span class="crm-gap"></span><span id="sum" class="crm-sub"></span>`
  $('#main').innerHTML =
    (tab === 'companies'
      ? '<div id="list" class="crm-well crm-companies" role="listbox" aria-label="Companies"></div>'
      : tab === 'complaints'
        ? '<div id="list" class="crm-well"></div>'
        : '<div id="list" style="display:contents"></div>') +
    `<section id="detail" class="crm-detail ${tab === 'companies' ? '' : 'crm-side'}" aria-label="Details"></section>`
  paintList(tab)
  paintDetail(tab)
  status(sentence(tab))
  go(reload(tab))
}

const selectedAttr = (t, row) => `aria-selected="${String(row.id) === t.selected}"`

function markSelected(tab) {
  if (state.tab !== tab) return
  for (const el of document.querySelectorAll('#list [data-id]')) {
    el.setAttribute('aria-selected', String(el.dataset.id === state[tab].selected))
  }
}

function paintList(tab) {
  const t = state[tab]
  if (!t.list) {
    $('#list').innerHTML = '<p class="crm-empty">Loading…</p>'
    return
  }
  $('#list').innerHTML = { deals: dealsHtml, complaints: complaintsHtml, companies: companiesHtml }[tab](t)
}

function paintDetail(tab) {
  if (state.tab !== tab) return
  const t = state[tab]
  const pane = $('#detail')
  if (tab !== 'companies') pane.hidden = !t.detail
  if (!t.detail) {
    pane.innerHTML = tab === 'companies' ? '<p class="crm-empty">Choose a company, or add one.</p>' : ''
    return
  }
  pane.innerHTML = { deals: dealHtml, complaints: complaintHtml, companies: companyHtml }[tab](t.detail)
}

const draftKey = () => `${state.tab}:${state[state.tab].selected}`

const commentBox = (label) => `
  <div class="crm-row">
    <textarea id="comment" maxlength="${state.tab === 'companies' ? 10000 : 4000}" aria-label="${label}" placeholder="What happened?">${esc(drafts.get(draftKey()))}</textarea>
    <button type="button" data-act="comment">Add</button>
  </div>`

const timelineHtml = (events) =>
  `<ul class="crm-notes">${events
    .map((e) =>
      e.kind === 'comment'
        ? `<li><div class="crm-meta"><b>${esc(e.author_name)}</b><span>${esc(when(e.created_at))}</span></div>${esc(e.body)}</li>`
        : `<li data-kind="change">${esc(e.body)} <small>· ${esc(e.author_name)}, ${esc(when(e.created_at))}</small></li>`,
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
  `<select data-set="owner_sub" aria-label="Owner">${options(ownerOptions(row), row.owner_sub ?? '')}</select>` +
  (row.owner_sub === state.me.sub ? '' : ' <button data-act="take">Take</button>')

const titleHtml = (title, sub) => `
  <div class="crm-row">
    <div style="flex:1 1 auto;min-width:0"><h1>${esc(title)}</h1><div class="crm-sub">${sub}</div></div>
    <button class="crm-x" data-act="dismiss" title="Close" aria-label="Close details">✕</button>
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

function dealsHtml(t) {
  const all = perCurrency(t.totals)
  $('#sum').innerHTML = all.length
    ? t.view === 'open'
      ? `${sumHtml(all)} open · <b title="Each deal’s value times how often its stage ends in a sale">${sumHtml(all, 'weighted')} expected</b>`
      : `${sumHtml(all)} ${t.view}`
    : ''
  if (t.view !== 'open') {
    if (!t.list.length) return `<div class="crm-well"><p class="crm-empty">${t.q || t.owner ? 'Nothing matches.' : `No deals ${t.view} yet.`}</p></div>`
    return `<div class="crm-well"><table class="crm-table"><thead><tr><th>Deal</th><th>Value</th>${t.view === 'lost' ? '<th>Why</th>' : ''}<th>Owner</th><th>Closed</th></tr></thead><tbody>${t.list
      .map(
        (d) => `<tr tabindex="0" data-id="${d.id}" ${selectedAttr(t, d)}><td><b>${esc(d.title)}</b><br>${esc(d.customer)}</td>
          <td>${esc(money(d.value, d.currency))}</td>${t.view === 'lost' ? `<td>${esc(state.options.lostReasons[d.lost_reason] ?? d.lost_reason)}</td>` : ''}
          <td>${esc(d.owner_name ?? '')}</td><td>${esc(when(d.closed_at))}</td></tr>`,
      )
      .join('')}</tbody></table></div>`
  }
  return `<div class="crm-board">${Object.entries(state.options.stages)
    .filter(([, s]) => s.open)
    .map(([id, s]) => {
      const totals = t.totals.filter((x) => x.stage === id)
      const count = totals.reduce((n, x) => n + x.count, 0)
      return `<div class="crm-col" data-stage="${id}"><h2>${esc(s.label)} (${count})</h2><div class="crm-col-sum">${sumHtml(totals)}</div>
        <div class="crm-cards">${t.list
          .filter((d) => d.stage === id)
          .map((d) => {
            const flag = dealFlag(d)
            return `<div class="crm-card" role="button" tabindex="0" draggable="true" data-id="${d.id}" data-flag="${Boolean(flag)}" ${selectedAttr(t, d)}>
              <b>${esc(d.title)}</b>${esc(d.customer)}
              <div class="crm-foot"><span>${d.value ? esc(money(d.value, d.currency)) : ''}</span><span class="crm-sub">${esc(d.owner_name ?? 'Nobody yet')}</span></div>
              ${flag ? `<span class="crm-flag">${esc(flag)}</span>` : ''}</div>`
          })
          .join('')}</div></div>`
    })
    .join('')}</div>`
}

function dealHtml({ deal: d, events }) {
  const stages = state.options.stages
  const open = stages[d.stage]?.open
  return `${titleHtml(d.title, d.value ? `<b>${esc(money(d.value, d.currency))}</b>` : 'No value yet')}
    ${dealFlag(d) ? `<p class="crm-flag">${esc(dealFlag(d))}</p>` : ''}
    <dl class="crm-facts">
      ${fact('Stage', open
        ? `<select data-set="stage" aria-label="Stage">${options(pairs(stages).filter(([id]) => stages[id].open), d.stage)}</select>`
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
      ${open ? '<button data-act="won">Won</button><button data-act="lost">Lost…</button>' : '<button data-act="reopen-deal">Reopen</button>'}
      <button data-act="edit-deal">Edit…</button>
      ${d.mayDelete ? '<button data-act="delete">Delete…</button>' : ''}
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
  return `<table class="crm-table"><thead><tr><th>#</th><th>Complaint</th><th>Priority</th><th>Status</th><th>Owner</th><th>${t.view === 'open' ? 'Due' : 'Resolved'}</th></tr></thead><tbody>${t.list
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

function complaintHtml({ complaint: c, events }) {
  const o = state.options
  const done = c.status === 'resolved' || c.status === 'closed'
  return `${titleHtml(c.subject, `Complaint #${c.id} · received ${esc(when(c.created_at))}${c.reopened ? ` · reopened ${plural(c.reopened, 'time')}` : ''}`)}
    <dl class="crm-facts">
      ${fact('Status', `<b>${esc(o.statuses[c.status])}</b>`)}
      ${fact(done ? 'Resolved' : 'Due', dueHtml(c))}
      ${fact('Priority', `<select data-set="priority" aria-label="Priority" ${done ? 'disabled' : ''}>${options(pairs(o.priorities), c.priority)}</select>`)}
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
        .map((s) => `<button data-act="step" data-step="${s}">${done && s === 'investigating' ? 'Reopen…' : esc(STEP[s] ?? o.statuses[s])}</button>`)
        .join('')}
      <button data-act="edit-complaint">Edit…</button>
      ${c.mayDelete ? '<button data-act="delete">Delete…</button>' : ''}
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
  } else if (next === 'investigating' && (c.status === 'resolved' || c.status === 'closed')) {
    await sheet(`Reopen #${c.id}`, [{ name: 'reason', label: 'Why', max: 1000, required: true }], 'Reopen', (out) =>
      patch('complaints', c.id, { status: next, ...out }),
    )
  } else {
    await patch('complaints', c.id, { status: next })
  }
}

/* --- companies ------------------------------------------------------------------ */

function companiesHtml(t) {
  $('#sum').textContent = ''
  return t.list.length
    ? t.list
        .map(
          (c) =>
            `<div class="crm-item" role="option" tabindex="0" data-id="${c.id}" ${selectedAttr(t, c)}>${esc(c.name)}` +
            `<small>${plural(c.contacts, 'contact')}${c.last_note ? ` · noted ${esc(when(c.last_note))}` : ''}</small></div>`,
        )
        .join('')
    : `<p class="crm-empty">${t.q ? 'Nothing matches.' : 'No companies yet.'}</p>`
}

/** One company's deals or complaints: a line each, opening the thing itself. */
const linesHtml = (tab, rows, line) =>
  rows.length
    ? `<table class="crm-contacts"><tbody>${rows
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
      <div style="flex:1 1 auto;min-width:0">
        <h1>${esc(company.name)}</h1>
        <div class="crm-sub">${company.website ? esc(company.website) : 'No website'}</div>
      </div>
      <button data-act="edit-company">Edit…</button>
      ${company.mayDelete ? '<button data-act="delete">Delete…</button>' : ''}
    </div>

    <h2>Contacts</h2>
    ${
      contacts.length
        ? `<table class="crm-contacts"><tbody>${contacts
            .map(
              (c) =>
                `<tr><td><b>${esc(c.name)}</b>${c.title ? `<br><span class="crm-sub">${esc(c.title)}</span>` : ''}</td>` +
                `<td>${esc(c.email)}</td><td>${esc(c.phone)}</td>` +
                `<td><button class="crm-link" data-act="edit-contact" data-id="${c.id}">Edit</button>` +
                `${c.mayDelete ? ` <button class="crm-x" data-act="delete-contact" data-id="${c.id}" title="Remove" aria-label="Remove ${esc(c.name)}">✕</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table>`
        : '<p class="crm-sub">Nobody yet.</p>'
    }
    ${cutHtml(contacts, totals.contacts)}
    <p><button data-act="add-contact">Add Contact…</button></p>

    <h2>Deals</h2>
    ${linesHtml('deals', deals, (d) => `<td>${esc(o.stages[d.stage]?.label)}</td><td>${esc(money(d.value, d.currency))}</td>`)}
    ${cutHtml(deals, totals.deals)}
    <p><button data-act="new-deal-here">New Deal…</button></p>

    <h2>Complaints</h2>
    ${linesHtml('complaints', complaints, (c) => `<td>${esc(o.statuses[c.status])}</td><td>${dueHtml(c)}</td>`)}
    ${cutHtml(complaints, totals.complaints)}
    <p><button data-act="new-complaint-here">New Complaint…</button></p>

    <h2>Notes</h2>${commentBox('Note')}
    <ul class="crm-notes">${notes
      .map(
        (n) =>
          `<li><div class="crm-meta"><b>${esc(n.author_name)}</b><span>${esc(when(n.created_at))}</span>` +
          `<span class="crm-gap"></span>${n.mayDelete ? `<button class="crm-x" data-act="delete-note" data-id="${n.id}" title="Delete" aria-label="Delete this note">✕</button>` : ''}</div>${esc(n.body)}</li>`,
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

/* --- what every button does -------------------------------------------------------- */

const ACTIONS = {
  new: () => (state.tab === 'companies' ? ACTIONS['new-company']() : create(state.tab)),
  dismiss: () => {
    Object.assign(state[state.tab], { selected: null, detail: null })
    markSelected(state.tab)
    paintDetail(state.tab)
  },
  take: ({ tab, row }) => patch(tab, row.id, { owner_sub: state.me.sub }),
  comment: async ({ tab, row }) => {
    const key = draftKey()
    const body = drafts.get(key) ?? ''
    if (!body.trim()) return $('#comment').focus()
    const answer = await api('POST', `${tab}/${row.id}/${tab === 'companies' ? 'notes' : 'comments'}`, { body })
    drafts.delete(key)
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
  delete: async ({ tab, row }) => {
    const what = {
      deals: `Delete “${row.title}” and its timeline, for everyone?`,
      complaints: `Delete complaint #${row.id} and its timeline, for everyone?\n\nResolving it keeps the record.`,
      companies: `Delete ${row.name}, with its contacts and notes, for everyone?\n\nIts deals and complaints are kept.`,
    }[tab]
    if (!(await confirm(what, 'Delete', 'stop'))) return
    await api('DELETE', `${tab}/${row.id}`)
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

  step: ({ row, btn }) => step(row, btn.dataset.step),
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
  'edit-contact': async ({ row, btn }) => {
    const contact = state.companies.detail.contacts.find((c) => String(c.id) === btn.dataset.id)
    const save = (out) => api('PATCH', `contacts/${contact.id}`, out)
    if (await sheet('Edit contact', contactFields(contact), 'Save', save)) await select('companies', row.id)
  },
  'delete-contact': async ({ row, btn }) => {
    if (!(await confirm('Remove this contact?', 'Remove'))) return
    await api('DELETE', `contacts/${btn.dataset.id}`)
    await Promise.all([select('companies', row.id), reload('companies')])
  },
  'delete-note': async ({ row, btn }) => {
    if (!(await confirm('Delete this note?', 'Delete'))) return
    await api('DELETE', `notes/${btn.dataset.id}`)
    await select('companies', row.id)
  },
  'new-deal-here': ({ row }) => create('deals', row),
  'new-complaint-here': ({ row }) => create('complaints', row),
}

/** One at a time: a second click on *Add* while the first is in flight is not a second note. */
let busy = false
async function act(name, btn) {
  if (busy) return
  busy = true
  const tab = state.tab
  try {
    await ACTIONS[name]({ tab, btn, row: state[tab].detail?.[NOUN[tab]] })
  } finally {
    busy = false
  }
}

$('#crm').addEventListener('click', (e) => {
  const btn = e.target.closest('button')
  // Nothing can be drawn before the service has said what the choices are.
  if (btn?.dataset.tab) return void (state.options && show(btn.dataset.tab))
  if (btn?.dataset.open) return go(open(btn.dataset.open, btn.dataset.id))
  if (btn?.dataset.act) return go(act(btn.dataset.act, btn))
  const row = e.target.closest('#list [data-id]')
  if (row) go(select(state.tab, row.dataset.id))
})

$('#crm').addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('#list [data-id]')) {
    e.preventDefault()
    go(select(state.tab, e.target.dataset.id))
  }
})

let searchTimer = 0
$('#crm').addEventListener('input', (e) => {
  if (e.target.id === 'comment') drafts.set(draftKey(), e.target.value)
  else if (e.target.dataset.filter === 'q') {
    const tab = state.tab
    state[tab].q = e.target.value.trim()
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => go(reload(tab)), 250)
  }
})

$('#crm').addEventListener('change', (e) => {
  const tab = state.tab
  const { filter, set } = e.target.dataset
  if (filter && filter !== 'q') {
    state[tab][filter] = e.target.value
    go(reload(tab))
  } else if (set) {
    // Refused: put the menu back to what is true.
    go(patch(tab, state[tab].selected, { [set]: e.target.value }).catch(() => paintDetail(tab)))
  }
})

/* --- dragging a deal along the board ------------------------------------------------ */

// The Stage menu in the detail pane does the same, for a keyboard or a touch
// screen, where the browser's own drag and drop never starts.
let dragged = null
const column = (e) => (dragged ? e.target.closest?.('.crm-col') : null)

$('#main').addEventListener('dragstart', (e) => {
  const card = e.target.closest?.('.crm-card')
  if (!card) return
  dragged = card.dataset.id
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData('text/plain', dragged)
})
$('#main').addEventListener('dragend', () => {
  dragged = null
  for (const c of document.querySelectorAll('.crm-col')) delete c.dataset.over
})
$('#main').addEventListener('dragover', (e) => {
  const over = column(e)
  if (over) e.preventDefault()
  for (const c of document.querySelectorAll('.crm-col')) {
    if (c === over) c.dataset.over = 'true'
    else delete c.dataset.over
  }
})
$('#main').addEventListener('drop', (e) => {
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
  state.me = await api('GET', 'me')
  $('#me').textContent = `Signed in as ${state.me.displayName}`
  state.options = await bw.api.json('GET', 'options').catch((err) => {
    // Only a service rolled back to before 1.1 has no such path.
    throw err.status === 404
      ? new Error("The CRM's service is an older version than this window. Ask your administrator to update it from Coffee Shop.")
      : err
  })
}

$('#refresh').addEventListener('click', () => {
  go(
    (async () => {
      if (!state.options) {
        await start()
        return show(state.tab)
      }
      const { tab } = state
      await Promise.all([reload(tab), state[tab].selected ? select(tab, state[tab].selected) : null])
    })(),
  )
})

go(start().then(() => show('deals')))
