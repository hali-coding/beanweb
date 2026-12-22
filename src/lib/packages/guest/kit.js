/*
 * `bw.ui`: the desktop's widgets for a package, as functions that return DOM
 * elements. No framework, nothing to build and nothing to import -- each one
 * is the markup `widgets/controls.tsx` renders, with the same class names and
 * the same stylesheet, so writing `<button class="b-button">` by hand gives
 * the same button.
 *
 * Injected after shim.js into packages of format 2 and up. Text given to any
 * of these is text, never markup.
 */
(function () {
  var bw = window.bw
  var root = document.documentElement
  var watchers = []

  /* --- theme -------------------------------------------------------------- */

  function tokenNames() {
    var names = {}
    var sheets = document.styleSheets
    for (var i = 0; i < sheets.length; i++) {
      var rules = sheets[i].cssRules
      for (var j = 0; j < rules.length; j++) {
        if (!/^:root/.test(rules[j].selectorText || '')) continue
        var style = rules[j].style
        for (var k = 0; k < style.length; k++) if (/^--/.test(style[k])) names[style[k]] = true
      }
    }
    return Object.keys(names)
  }

  /* `{ name: 'dark', colors: { panel: '#6e6e6e', … } }`, for drawing on a
   * canvas. Anything drawn with CSS only has to say `var(--panel)`. */
  bw.theme = function () {
    var style = getComputedStyle(root)
    var colors = {}
    tokenNames().forEach(function (name) {
      var value = style.getPropertyValue(name).trim()
      if (/^(#|rgb|hsl)/.test(value)) colors[name.slice(2)] = value
    })
    return { name: root.getAttribute('data-theme') || 'light', colors: colors }
  }

  bw.onTheme = function (fn) {
    watchers.push(fn)
    return function () { watchers = watchers.filter(function (w) { return w !== fn }) }
  }

  window.addEventListener('message', function (e) {
    if (e.source !== parent || !e.data || e.data.event !== 'theme') return
    var name = String(e.data.theme)
    if (root.getAttribute('data-theme') === name) return
    root.setAttribute('data-theme', name)
    var theme = bw.theme()
    watchers.slice().forEach(function (fn) { fn(theme) })
  })

  /* --- building blocks ---------------------------------------------------- */

  function add(node, children) {
    children.forEach(function (child) {
      if (Array.isArray(child)) add(node, child)
      else if (child !== null && child !== undefined && child !== false) {
        node.append(child instanceof Node ? child : String(child))
      }
    })
    return node
  }

  /* el('div', { class: 'x', onClick: fn, hidden: true }, 'text', child) */
  function el(tag, props) {
    var node = document.createElement(tag)
    set(node, props)
    return add(node, Array.prototype.slice.call(arguments, 2))
  }

  function set(node, props) {
    Object.keys(props || {}).forEach(function (key) {
      var value = props[key]
      if (value === undefined || value === null) return
      if (key === 'class' || key === 'className') value && node.classList.add.apply(node.classList, String(value).split(/\s+/).filter(Boolean))
      else if (/^on[A-Z]/.test(key)) node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'data') Object.assign(node.dataset, value)
      else if (key === 'style') typeof value === 'string' ? (node.style.cssText = value) : Object.assign(node.style, value)
      else if (key in node && !/^(list|form|width|height)$/.test(key)) node[key] = value
      else if (value !== false || /^aria-/.test(key)) node.setAttribute(key, value === true && !/^aria-/.test(key) ? '' : String(value))
    })
    return node
  }

  /* The options a builder knows are taken out; the rest go on the element. */
  function rest(options, known) {
    var out = {}
    Object.keys(options || {}).forEach(function (key) {
      if (known.indexOf(key) < 0) out[key] = options[key]
    })
    return out
  }

  function button(label, onClick, options) {
    options = options || {}
    var node = el('button', { type: 'button', class: 'b-button' }, label)
    if (options.isDefault) node.classList.add('b-button--default')
    if (options.tool) node.classList.add('b-button--tool')
    if (options.pressed !== undefined) node.setAttribute('aria-pressed', String(!!options.pressed))
    if (onClick) node.addEventListener('click', onClick)
    return set(node, rest(options, ['isDefault', 'tool', 'pressed']))
  }

  function toggle(type, mark, label, options) {
    options = options || {}
    var input = el('input', { type: type })
    set(input, rest(options, ['onChange', 'class']))
    if (options.onChange) input.addEventListener('change', function () { options.onChange(input.checked, input) })
    var node = el('label', { class: 'b-control-row' }, input, el('span', { class: mark, 'aria-hidden': 'true' }), el('span', null, label))
    if (options.class) set(node, { class: options.class })
    node.input = input
    return node
  }

  var groups = 0

  /* One choice of several: radio('Size', [{ value, label }], { value, onChange }) */
  function radios(label, choices, options) {
    options = options || {}
    var name = 'bw-radio-' + ++groups
    var node = el('div', { class: 'b-vgroup', role: 'radiogroup', 'aria-label': label })
    readChoices(choices).forEach(function (choice) {
      node.append(toggle('radio', 'b-radio-dot', choice.label, {
        name: name,
        value: choice.value,
        checked: choice.value === String(options.value),
        onChange: function () { if (options.onChange) options.onChange(choice.value) },
      }))
    })
    Object.defineProperty(node, 'value', {
      get: function () { var on = node.querySelector('input:checked'); return on ? on.value : null },
      set: function (value) { node.querySelectorAll('input').forEach(function (i) { i.checked = i.value === String(value) }) },
    })
    return node
  }

  function readChoices(choices) {
    return choices.map(function (choice) {
      return typeof choice === 'object'
        ? { value: String(choice.value), label: String(choice.label), disabled: !!choice.disabled }
        : { value: String(choice), label: String(choice) }
    })
  }

  function textField(options) {
    options = options || {}
    var node = el(options.multiline ? 'textarea' : 'input', { class: 'b-textcontrol' })
    if (options.multiline) node.classList.add('b-scroll')
    else node.type = options.type || 'text'
    node.spellcheck = false
    node.autocomplete = 'off'
    if (options.label) node.setAttribute('aria-label', options.label)
    if (options.onInput) node.addEventListener('input', function () { options.onInput(node.value) })
    if (options.onEnter) {
      node.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' || e.isComposing) return
        e.preventDefault()
        options.onEnter(node.value)
      })
    }
    return set(node, rest(options, ['multiline', 'type', 'label', 'onInput', 'onEnter']))
  }

  function select(choices, options) {
    options = options || {}
    var node = el('select', { class: 'b-select' })
    node.setOptions = function (next, value) {
      var keep = value === undefined ? node.value : String(value)
      node.replaceChildren.apply(node, readChoices(next).map(function (c) {
        return el('option', { value: c.value, disabled: c.disabled }, c.label)
      }))
      node.value = keep
    }
    node.setOptions(choices, options.value === undefined ? (choices.length ? readChoices(choices)[0].value : '') : options.value)
    if (options.label) node.setAttribute('aria-label', options.label)
    if (options.onChange) node.addEventListener('change', function () { options.onChange(node.value) })
    return set(node, rest(options, ['value', 'label', 'onChange']))
  }

  /* Move `at` by an arrow key among `count`, or -1 if the key is not one. */
  function step(key, at, count, back, forward) {
    if (!count) return -1
    if (key === back) return Math.max(0, at - 1)
    if (key === forward) return Math.min(count - 1, at + 1)
    if (key === 'Home') return 0
    if (key === 'End') return count - 1
    return -1
  }

  function list(items, options) {
    options = options || {}
    var node = el('div', { class: 'b-list b-scroll', role: 'listbox', tabIndex: 0 })
    if (options.label) node.setAttribute('aria-label', options.label)
    var rows = []
    var selected = null

    function show() {
      Array.prototype.forEach.call(node.children, function (row, i) {
        var on = !!rows[i] && rows[i].id === selected
        row.dataset.selected = String(on)
        row.setAttribute('aria-selected', String(on))
        if (on && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' })
      })
    }
    function choose(row) {
      if (row.id === selected) return
      selected = row.id
      show()
      if (options.onSelect) options.onSelect(row.id, row.item)
    }
    node.setItems = function (next, value) {
      rows = next.map(function (item) {
        return typeof item === 'object'
          ? { id: String(item.id), item: item, label: item.label }
          : { id: String(item), item: item, label: String(item) }
      })
      if (value !== undefined) selected = value === null ? null : String(value)
      if (!rows.some(function (r) { return r.id === selected })) selected = null
      node.replaceChildren.apply(node, rows.map(function (row) {
        return el('div', {
          class: 'b-list-item',
          role: 'option',
          onClick: function () { choose(row) },
          onDblclick: function () { if (options.onOpen) options.onOpen(row.id, row.item) },
        }, row.label)
      }))
      show()
    }
    node.select = function (id) { selected = id === null ? null : String(id); show() }
    Object.defineProperty(node, 'selected', { get: function () { return selected } })
    node.addEventListener('keydown', function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) return
      var at = rows.findIndex(function (r) { return r.id === selected })
      if (e.key === 'Enter' && at >= 0 && options.onOpen) {
        e.preventDefault()
        e.stopPropagation()
        options.onOpen(rows[at].id, rows[at].item)
        return
      }
      var to = step(e.key, at, rows.length, 'ArrowUp', 'ArrowDown')
      if (to < 0) return
      e.preventDefault()
      choose(rows[to])
    })
    node.setItems(items || [], options.selected)
    return set(node, rest(options, ['label', 'selected', 'onSelect', 'onOpen']))
  }

  function tabs(items, options) {
    options = options || {}
    var node = el('div', { class: 'b-tabs', role: 'tablist' })
    if (options.label) node.setAttribute('aria-label', options.label)
    var selected
    node.select = function (id) {
      selected = id
      Array.prototype.forEach.call(node.children, function (tab) {
        var on = tab.dataset.tab === id
        tab.setAttribute('aria-selected', String(on))
        tab.tabIndex = on ? 0 : -1
      })
    }
    function choose(id) {
      if (id === selected) return
      node.select(id)
      if (options.onSelect) options.onSelect(id)
    }
    items.forEach(function (item) {
      node.append(el('button', { type: 'button', role: 'tab', class: 'b-tab', data: { tab: item.id }, onClick: function () { choose(item.id) } }, item.label))
    })
    node.setLabel = function (id) {
      var tab = Array.prototype.find.call(node.children, function (t) { return t.dataset.tab === id })
      if (tab) { tab.replaceChildren(); add(tab, Array.prototype.slice.call(arguments, 1)) }
    }
    Object.defineProperty(node, 'selected', { get: function () { return selected } })
    node.addEventListener('keydown', function (e) {
      var at = items.findIndex(function (i) { return i.id === selected })
      var to = step(e.key, at, items.length, 'ArrowLeft', 'ArrowRight')
      if (to < 0 || e.altKey) return
      e.preventDefault()
      choose(items[to].id)
      node.children[to].focus()
    })
    node.select(options.selected === undefined ? items[0] && items[0].id : options.selected)
    return node
  }

  function group(cls, role) {
    return function () {
      return add(el('div', role ? { class: cls, role: role } : { class: cls }), Array.prototype.slice.call(arguments))
    }
  }

  function box(label) {
    return add(el('div', { class: 'b-box' }, label ? el('span', { class: 'b-box-label' }, label) : null), Array.prototype.slice.call(arguments, 1))
  }

  function statusLine() {
    var node = el('div', { class: 'b-statusline', role: 'status' })
    node.set = function () {
      node.replaceChildren()
      return add(node, Array.prototype.slice.call(arguments))
    }
    return node.set.apply(null, arguments)
  }

  function progress(value, max) {
    var fill = el('div', { class: 'b-statusbar-fill' })
    var node = el('div', { class: 'b-statusbar', role: 'progressbar', 'aria-valuemin': '0' }, fill)
    node.set = function (now, of) {
      if (of !== undefined) max = of
      node.setAttribute('aria-valuemax', String(max || 100))
      node.setAttribute('aria-valuenow', String(now))
      fill.style.width = Math.max(0, Math.min(100, (now / (max || 100)) * 100)) + '%'
    }
    node.set(value || 0)
    return node
  }

  /* --- sheets ---------------------------------------------------------------
   * sheet({ title, content, ok, cancel, submit }) resolves to what `submit`
   * returned, or true without one, and to null if it was cancelled. `submit`
   * keeps it open by returning false, or by throwing: the message is shown.
   * The menu bar does nothing while one is up (see shim.js), and there are no
   * forms, because the sandbox blocks them.
   */
  function sheet(options) {
    return new Promise(function (resolve) {
      var before = document.activeElement
      var busy = false
      var first = null
      var error = el('p', { class: 'b-sheet-error', role: 'alert', hidden: true })
      var ok = button(options.ok || 'OK', go, { isDefault: true })
      var body = add(el('div', { class: 'b-sheet-body' }), [options.content])
      var panel = el('div', { class: 'b-sheet', tabindex: '-1', role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
        options.title ? el('h2', { class: 'b-sheet-title' }, options.title) : null,
        body,
        error,
        el('div', { class: 'b-sheet-buttons' }, options.cancel === null ? null : button(options.cancel || 'Cancel', function () { finish(null) }), ok))
      if (options.width) panel.style.width = options.width + 'px'
      var scrim = el('div', { class: 'b-sheet-scrim' }, panel)
      var covered = Array.prototype.filter.call(document.body.children, function (n) { return !n.inert })

      function finish(value) {
        if (busy && value === null) return
        scrim.remove()
        covered.forEach(function (n) { n.inert = false })
        if (before && before.isConnected && before.focus) before.focus()
        resolve(value)
      }
      function again() {
        busy = false
        ok.disabled = false
        // A button loses the keyboard when it is disabled.
        if (!scrim.contains(document.activeElement)) (first || ok).focus()
      }
      function go() {
        if (busy) return
        busy = true
        ok.disabled = true
        error.hidden = true
        Promise.resolve()
          .then(function () { return options.submit ? options.submit() : true })
          .then(
            function (value) { again(); if (value !== false) finish(value === undefined ? true : value) },
            function (err) {
              again()
              error.textContent = String((err && err.message) || err)
              error.hidden = false
            },
          )
      }
      // The keys are heard here, so a press outside must not take them away.
      scrim.addEventListener('mousedown', function (e) { if (e.target === scrim) e.preventDefault() })
      scrim.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null) }
        else if (e.key === 'Enter' && !e.isComposing && !e.defaultPrevented && !e.target.closest('textarea, button, select, a')) {
          e.preventDefault()
          e.stopPropagation()
          go()
        }
      })
      covered.forEach(function (n) { n.inert = true })
      document.body.append(scrim)
      first = body.querySelector('input:not([disabled]), textarea, select, [tabindex="0"]')
      ;(first || ok).focus()
      if (first && first.select) first.select()
    })
  }

  /* Ask for one line of text. `check` returns what is wrong with it, or nothing. */
  function ask(title, value, options) {
    options = options || {}
    var field = textField({ value: value || '', label: options.label || title, maxLength: options.maxLength })
    return sheet({
      title: title,
      ok: options.ok,
      content: options.label ? el('label', { class: 'b-field' }, el('span', null, options.label), field) : field,
      submit: function () {
        var text = field.value.trim()
        if (!text) return false
        var wrong = options.check && options.check(text)
        if (wrong) throw new Error(wrong)
        return text
      },
    })
  }

  bw.ui = {
    el: el,
    button: button,
    checkbox: function (label, options) { return toggle('checkbox', 'b-checkbox-box', label, options) },
    radios: radios,
    textField: textField,
    select: select,
    list: list,
    tabs: tabs,
    box: box,
    toolbar: group('b-toolbar', 'toolbar'),
    separator: function () { return el('span', { class: 'b-toolbar-separator', role: 'separator' }) },
    spacer: function () { return el('span', { class: 'b-spacer' }) },
    row: group('b-hgroup'),
    column: group('b-vgroup'),
    scroll: group('b-scroll'),
    field: function (label, control) { return el('label', { class: 'b-field' }, el('span', null, label), control) },
    statusLine: statusLine,
    progress: progress,
    sheet: sheet,
    prompt: ask,
  }
})()
