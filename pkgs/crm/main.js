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
 */

const style = document.createElement('style')
style.textContent = `
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; background: #d8d8d8; color: #000;
       font: 12px/15px "Segoe UI", system-ui, sans-serif; }
.crm { display: flex; flex-direction: column; height: 100%; }
.crm-bar { display: flex; align-items: center; gap: 6px; padding: 6px;
           box-shadow: inset 0 -1px 0 #a8a8a8; }
.crm-gap { flex: 1 1 auto; }
button { font: inherit; padding: 2px 10px; background: #d8d8d8; color: #000;
  border: 1px solid #6e6e6e; border-radius: 3px;
  box-shadow: inset 1px 1px 0 #fff, inset -1px -1px 0 #a8a8a8; }
button:active { box-shadow: inset 1px 1px 0 #a8a8a8, inset -1px -1px 0 #fff; }
button:disabled { color: #8a8a8a; }
button.crm-link { border: none; box-shadow: none; background: none; padding: 0 2px; color: #4a4a4a; }
input, textarea { font: inherit; padding: 3px 5px; background: #fff; color: #000;
  border: 1px solid #6e6e6e; box-shadow: inset 1px 1px 0 #a8a8a8; }
textarea { resize: vertical; width: 100%; min-height: 48px; }
.crm-main { flex: 1 1 auto; min-height: 0; display: flex; gap: 8px; padding: 8px; }
.crm-list { width: 220px; flex: none; display: flex; flex-direction: column; gap: 6px; }
.crm-list input { width: 100%; }
.crm-companies { flex: 1 1 auto; overflow: auto; margin: 0; padding: 0; list-style: none;
  background: #fff; border: 1px solid #6e6e6e; box-shadow: inset 1px 1px 0 #a8a8a8; }
.crm-companies li { padding: 4px 6px; cursor: default; border-bottom: 1px solid #eee; }
.crm-companies li small { display: block; color: #6a6a6a; }
.crm-companies li[aria-selected="true"] { background: #aab8d6; }
.crm-detail { flex: 1 1 auto; min-width: 0; overflow: auto; padding: 8px 10px; background: #e8e8e8;
  box-shadow: inset 1px 1px 0 #a8a8a8, inset -1px -1px 0 #fff; }
.crm-detail h1 { margin: 0 0 2px; font-size: 15px; }
.crm-detail h2 { margin: 14px 0 6px; font-size: 12px; text-transform: uppercase; color: #4a4a4a; letter-spacing: .04em; }
.crm-sub { color: #4a4a4a; }
.crm-contacts { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #c0c0c0; }
.crm-contacts td { padding: 3px 6px; border-bottom: 1px solid #eee; }
.crm-notes { margin: 0; padding: 0; list-style: none; }
.crm-notes li { margin: 0 0 6px; padding: 6px 8px; background: #fff; border: 1px solid #c0c0c0; white-space: pre-wrap; }
.crm-notes .crm-meta { display: flex; gap: 6px; color: #6a6a6a; font-size: 11px; margin-bottom: 2px; white-space: normal; }
.crm-empty { color: #6a6a6a; padding: 20px; text-align: center; }
.crm-row { display: flex; gap: 6px; align-items: flex-start; }
.crm-status { flex: none; padding: 4px 8px; box-shadow: inset 0 1px 0 #a8a8a8; color: #4a4a4a; }
.crm-modal { position: fixed; inset: 0; background: rgba(0,0,0,.3);
             display: flex; align-items: center; justify-content: center; }
.crm-modal[hidden] { display: none; }
.crm-sheet { width: 300px; max-width: 92%; padding: 12px; background: #d8d8d8; border: 1px solid #6e6e6e;
             box-shadow: inset 1px 1px 0 #fff, 2px 2px 6px rgba(0,0,0,.3); }
.crm-sheet h2 { margin: 0 0 8px; font-size: 12px; }
.crm-sheet label { display: block; margin-bottom: 8px; }
.crm-sheet label input { display: block; width: 100%; margin-top: 2px; }
.crm-sheet-buttons { display: flex; justify-content: flex-end; gap: 6px; }`
document.head.appendChild(style)

document.body.innerHTML = `
<div class="crm">
  <div class="crm-bar">
    <button id="add-company">New Company…</button>
    <span class="crm-gap"></span>
    <span id="me" class="crm-sub"></span>
    <button id="refresh">Refresh</button>
  </div>
  <div class="crm-main">
    <div class="crm-list">
      <input id="search" type="search" placeholder="Search companies…" aria-label="Search companies">
      <ul id="companies" class="crm-companies" role="listbox" aria-label="Companies"></ul>
    </div>
    <section id="detail" class="crm-detail"><p class="crm-empty">Choose a company, or add one.</p></section>
  </div>
  <div id="status" class="crm-status">Connecting…</div>
</div>
<div id="modal" class="crm-modal" hidden>
  <div id="sheet" class="crm-sheet" role="dialog"></div>
</div>`

const $ = (sel) => document.querySelector(sel)

/** Text for HTML. Everything from the service is data, never markup. */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const when = (iso) => {
  const d = new Date(iso)
  return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

const state = { companies: [], selected: null, detail: null }

function status(text) {
  $('#status').textContent = text
}

/** Every call goes through here, so a failure is said in one place. */
async function api(method, path, data) {
  try {
    return await bw.api.json(method, path, data)
  } catch (err) {
    const message =
      err.status === 503
        ? "The CRM's service is not running. Ask your administrator to deploy it from Coffee Shop."
        : err.status === 403
          ? 'Your account is not allowed to do that.'
          : err.message
    status(message)
    throw err
  }
}

/* --- a sheet, since a sandboxed frame has no prompt() ------------------- */

/*
 * No <form> anywhere in this file: the frame is sandboxed without
 * allow-forms, and there the browser blocks a submission *before* firing
 * the submit event, so an onsubmit handler never runs at all. Buttons and
 * Enter are wired by hand instead.
 */

function sheet(title, fields, submitLabel) {
  return new Promise((resolve) => {
    const form = $('#sheet')
    form.innerHTML =
      `<h2>${esc(title)}</h2>` +
      fields
        .map(
          (f) =>
            `<label>${esc(f.label)}<input name="${f.name}" ${f.type ? `type="${f.type}"` : ''} ${f.required ? 'required' : ''} maxlength="${f.max ?? 200}"></label>`,
        )
        .join('') +
      `<div class="crm-sheet-buttons"><button type="button" data-cancel>Cancel</button><button type="button" data-submit>${esc(submitLabel)}</button></div>`
    const done = (value) => {
      $('#modal').hidden = true
      form.onkeydown = null
      resolve(value)
    }
    const submit = () => {
      const out = {}
      for (const f of fields) {
        const input = form.querySelector(`[name="${f.name}"]`)
        if (f.required && !input.value.trim()) {
          input.focus()
          return
        }
        out[f.name] = input.value
      }
      done(out)
    }
    form.querySelector('[data-cancel]').onclick = () => done(null)
    form.querySelector('[data-submit]').onclick = submit
    form.onkeydown = (e) => {
      if (e.key === 'Escape') done(null)
      else if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
        e.preventDefault()
        submit()
      }
    }
    $('#modal').hidden = false
    form.querySelector('input')?.focus()
  })
}

/* --- the list ------------------------------------------------------------ */

async function loadCompanies() {
  const q = $('#search').value.trim()
  const { companies } = await api('GET', `companies${q ? `?q=${encodeURIComponent(q)}` : ''}`)
  state.companies = companies
  paintCompanies()
  status(`${companies.length} ${companies.length === 1 ? 'company' : 'companies'}`)
}

function paintCompanies() {
  const ul = $('#companies')
  ul.innerHTML = state.companies.length
    ? state.companies
        .map(
          (c) =>
            `<li role="option" data-id="${c.id}" aria-selected="${String(c.id) === String(state.selected)}">${esc(c.name)}` +
            `<small>${c.contacts} ${c.contacts === 1 ? 'contact' : 'contacts'}${c.last_note ? ` · noted ${esc(when(c.last_note))}` : ''}</small></li>`,
        )
        .join('')
    : `<li class="crm-empty">${$('#search').value ? 'Nothing matches.' : 'No companies yet.'}</li>`
}

$('#companies').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]')
  if (li) void select(li.dataset.id)
})

let searchTimer = 0
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => void loadCompanies().catch(() => undefined), 250)
})

/* --- one company --------------------------------------------------------- */

async function select(id) {
  state.selected = id
  paintCompanies()
  try {
    state.detail = await api('GET', `companies/${id}`)
    paintDetail()
  } catch {
    state.detail = null
    $('#detail').innerHTML = '<p class="crm-empty">That company could not be loaded.</p>'
  }
}

function paintDetail() {
  const { company, contacts, notes } = state.detail
  $('#detail').innerHTML = `
    <div class="crm-row">
      <div style="flex:1 1 auto">
        <h1>${esc(company.name)}</h1>
        <div class="crm-sub">${company.website ? esc(company.website) : 'No website'}</div>
      </div>
      ${company.mayDelete ? '<button data-act="delete-company">Delete…</button>' : ''}
    </div>

    <h2>Contacts</h2>
    ${
      contacts.length
        ? `<table class="crm-contacts"><tbody>${contacts
            .map(
              (c) =>
                `<tr><td><b>${esc(c.name)}</b>${c.title ? `<br><span class="crm-sub">${esc(c.title)}</span>` : ''}</td>` +
                `<td>${esc(c.email)}</td><td>${esc(c.phone)}</td>` +
                `<td>${c.mayDelete ? `<button class="crm-link" data-act="delete-contact" data-id="${c.id}" title="Remove">✕</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table>`
        : '<p class="crm-sub">Nobody yet.</p>'
    }
    <p><button data-act="add-contact">Add Contact…</button></p>

    <h2>Notes</h2>
    <div class="crm-row">
      <textarea id="note-body" maxlength="10000" placeholder="What happened?"></textarea>
      <button type="button" id="note-add">Add</button>
    </div>
    <ul class="crm-notes">${notes
      .map(
        (n) =>
          `<li><div class="crm-meta"><b>${esc(n.author_name)}</b><span>${esc(when(n.created_at))}</span>` +
          `<span class="crm-gap"></span>${n.mayDelete ? `<button class="crm-link" data-act="delete-note" data-id="${n.id}" title="Delete">✕</button>` : ''}</div>${esc(n.body)}</li>`,
      )
      .join('')}</ul>`

  $('#note-add').onclick = async () => {
    const body = $('#note-body').value
    if (!body.trim()) return
    await api('POST', `companies/${company.id}/notes`, { body })
    await select(company.id)
    void loadCompanies().catch(() => undefined)
    status('Note added.')
  }
}

$('#detail').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]')
  if (!btn || !state.detail) return
  const { company } = state.detail
  try {
    if (btn.dataset.act === 'add-contact') {
      const v = await sheet(
        `New contact at ${company.name}`,
        [
          { name: 'name', label: 'Name', required: true },
          { name: 'title', label: 'Title' },
          { name: 'email', label: 'Email', type: 'email', max: 320 },
          { name: 'phone', label: 'Phone', max: 50 },
        ],
        'Add',
      )
      if (!v) return
      await api('POST', `companies/${company.id}/contacts`, v)
      await select(company.id)
      void loadCompanies().catch(() => undefined)
    } else if (btn.dataset.act === 'delete-contact') {
      if ((await bw.alert('Remove this contact?', 'warn', ['Cancel', 'Remove'])) !== 1) return
      await api('DELETE', `contacts/${btn.dataset.id}`)
      await select(company.id)
    } else if (btn.dataset.act === 'delete-note') {
      if ((await bw.alert('Delete this note?', 'warn', ['Cancel', 'Delete'])) !== 1) return
      await api('DELETE', `notes/${btn.dataset.id}`)
      await select(company.id)
    } else if (btn.dataset.act === 'delete-company') {
      const answer = await bw.alert(
        `Delete ${company.name}, with its contacts and notes, for everyone?`,
        'stop',
        ['Cancel', 'Delete'],
      )
      if (answer !== 1) return
      await api('DELETE', `companies/${company.id}`)
      state.selected = null
      state.detail = null
      $('#detail').innerHTML = '<p class="crm-empty">Choose a company, or add one.</p>'
      await loadCompanies()
    }
  } catch {
    /* already said in the status line */
  }
})

$('#add-company').addEventListener('click', async () => {
  const v = await sheet(
    'New company',
    [
      { name: 'name', label: 'Name', required: true },
      { name: 'website', label: 'Website', max: 500 },
    ],
    'Add',
  )
  if (!v) return
  try {
    const { company } = await api('POST', 'companies', v)
    $('#search').value = ''
    await loadCompanies()
    await select(company.id)
  } catch {
    /* said */
  }
})

$('#refresh').addEventListener('click', () => {
  void loadCompanies().catch(() => undefined)
  if (state.selected) void select(state.selected)
})

/* --- start ---------------------------------------------------------------- */

;(async () => {
  try {
    const me = await api('GET', 'me')
    $('#me').textContent = `Signed in as ${me.displayName}`
    await loadCompanies()
  } catch (err) {
    if (/needs BeanWeb Pro/.test(err.message)) status(err.message)
  }
})()
