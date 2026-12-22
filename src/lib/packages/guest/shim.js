/*
 * The API a package author writes against, and the first script in its frame.
 *
 * Inlined as text by `lib/packages/document.ts` (imported with `?raw`), so it
 * is plain browser JavaScript with no imports. A promise per call over
 * `postMessage`, so a package never sees the wire format. Kept small: every
 * verb here is one the host has to defend, and `lib/packages/bridge.ts` is the
 * list of what it will answer.
 */
(function () {
  var seq = 0
  var pending = new Map()
  var listeners = {}

  /*
   * The policy on this page has no say over WebRTC, which is a way out. This
   * stops an accident only: a frame inside this one starts with its own.
   */
  ;['RTCPeerConnection', 'webkitRTCPeerConnection'].forEach(function (name) {
    try { delete window[name] } catch (e) { /* not there */ }
  })

  /* The package has a sheet of its own up, which its menus must wait for. */
  function modal() {
    return !!document.querySelector('.b-sheet-scrim')
  }

  window.addEventListener('message', function (e) {
    // Only the page around this frame speaks for the host.
    if (e.source !== parent) return
    var m = e.data
    if (!m || typeof m !== 'object') return
    if (typeof m.event === 'string') {
      if (listeners[m.event]) listeners[m.event](m)
      return
    }
    // A reply without a matching request is dropped rather than guessed at.
    if (typeof m.id !== 'number') return
    var entry = pending.get(m.id)
    if (!entry) return
    pending.delete(m.id)
    if (m.ok) entry.resolve(m.value)
    else entry.reject(new Error(m.error || 'refused'))
  })

  function call(verb, args) {
    var id = ++seq
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject })
      parent.postMessage(Object.assign({}, args || {}, { id: id, verb: verb }), '*')
    })
  }

  /* A call nobody is waiting on. An older host refuses it, and that is fine. */
  function tell(verb, args) {
    call(verb, args).catch(function () {})
  }

  /* --- being a window ------------------------------------------------------
   * Events in a frame never reach the page around it, so without these two a
   * click in a package would not raise its window and Alt+W would do nothing.
   */

  window.addEventListener('pointerdown', function () {
    // A page that cancels the mousedown would otherwise never take the focus.
    if (!document.hasFocus()) window.focus()
    tell('window.press')
  }, true)

  /*
   * The browser refuses `focus()` to a frame that has not got the keyboard,
   * and a starting package has not: the desktop hands it over once the page
   * has loaded. So the element waits for it, which also keeps a package in a
   * window behind from taking the keyboard by accident.
   */
  var wanted = null
  var focus = HTMLElement.prototype.focus
  HTMLElement.prototype.focus = function (options) {
    wanted = document.hasFocus() ? null : this
    if (!wanted) focus.call(this, options)
  }
  window.addEventListener('focus', function () {
    var el = wanted
    wanted = null
    if (el && el.isConnected) focus.call(el)
  })

  window.addEventListener('keydown', function (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return
    var key = letter(e)
    if (key !== 'w' && key !== 'tab') return
    e.preventDefault()
    e.stopImmediatePropagation()
    tell('window.key', { key: key, shift: e.shiftKey })
  }, true)

  /* --- menus ---------------------------------------------------------------
   * The host draws them, so an item crosses as text and an id. Its `onSelect`
   * stays here. A few past sets are kept: an app that redraws its menus while
   * one is open must still hear the pick.
   */

  var itemSeq = 0
  var sets = []
  var shortcuts = []

  function strip(items, set, keys) {
    return (items || []).map(function (item) {
      if (!item || item.separator) return { separator: true }
      var id = 'i' + ++itemSeq
      set.set(id, item)
      var key = item.shortcut ? parseShortcut(item.shortcut) : null
      if (keys && key) keys.push({ key: key, item: item })
      return {
        id: id,
        label: String(item.label),
        shortcut: key ? String(item.shortcut) : undefined,
        disabled: !!item.disabled,
        checked: !!item.checked,
      }
    })
  }

  function run(item) {
    if (item && !item.disabled && typeof item.onSelect === 'function') item.onSelect()
  }

  function setMenus(menus) {
    var set = new Map()
    var keys = []
    var plain = (menus || []).map(function (menu) {
      return { title: String(menu.title), items: strip(menu.items, set, keys) }
    })
    sets.push(set)
    if (sets.length > 4) sets.shift()
    shortcuts = keys
    return call('menu.set', { menus: plain })
  }

  listeners.menu = function (m) {
    if (modal()) return
    for (var i = sets.length - 1; i >= 0; i--) {
      if (sets[i].has(m.item)) return run(sets[i].get(m.item))
    }
  }

  /* `at` is the event that asked for it, or anything with a clientX/clientY. */
  function popupMenu(items, at) {
    if (at && typeof at.preventDefault === 'function') at.preventDefault()
    var set = new Map()
    var plain = strip(items, set)
    return call('menu.popup', {
      items: plain,
      x: (at && at.clientX) || 0,
      y: (at && at.clientY) || 0,
    }).then(function (id) {
      var item = set.get(id)
      run(item)
      return item || null
    })
  }

  /* 'Alt+Shift+Z', 'F2', 'Del'. The label is the binding, so it is never a lie:
   * one with Ctrl or anything else, which are the browser's, is not shown. */
  function parseShortcut(text) {
    var parts = String(text).toLowerCase().split('+')
    var key = parts.pop() || '+'
    var names = { del: 'delete', esc: 'escape', space: ' ', plus: '+', left: 'arrowleft', right: 'arrowright', up: 'arrowup', down: 'arrowdown' }
    if (parts.some(function (part) { return part && part !== 'alt' && part !== 'shift' })) return null
    return {
      key: names[key] || key,
      alt: parts.indexOf('alt') >= 0,
      shift: parts.indexOf('shift') >= 0,
    }
  }

  /* The letter pressed. Alt on a Mac types another character (Alt+S is ß), and
   * there the key's own position is the only thing left to go by. */
  function letter(e) {
    var key = String(e.key || '').toLowerCase()
    if (e.altKey && key.length === 1 && key.charCodeAt(0) > 126) {
      var m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code || '')
      if (m) return (m[1] || m[2]).toLowerCase()
    }
    return key
  }

  function typing(el) {
    return !!el && !!el.matches && el.matches('textarea, select, [contenteditable], input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=range])')
  }

  window.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey) return
    var key = letter(e)
    var bound = shortcuts.filter(function (s) {
      return s.key.key === key && s.key.alt === e.altKey && s.key.shift === e.shiftKey
    })
    if (!bound.length) return
    // Delete, or a bare letter, belongs to the field being typed in.
    if (!e.altKey && !/^f\d+$/.test(key) && typing(e.target)) return
    // Even when it is disabled: Alt+S with nothing to save is not the browser's.
    e.preventDefault()
    if (e.repeat || modal()) return
    var ready = bound.find(function (s) { return !s.item.disabled })
    if (ready) run(ready.item)
  })

  /* --- unsaved work --------------------------------------------------------
   * The host asks the question when the window is closed. `onSave` is what
   * its Save button runs: anything but `false`, or an error, means saved.
   */

  var saver = null
  var dirty = false

  function setDirty(value) {
    dirty = !!value
    return call('window.dirty', { dirty: dirty, canSave: !!saver })
  }

  listeners.save = function (m) {
    tell('window.saving', { token: m.token })
    Promise.resolve()
      .then(function () { return saver ? saver() : false })
      .then(
        function (ok) { tell('window.saved', { token: m.token, ok: ok !== false }) },
        function () { tell('window.saved', { token: m.token, ok: false }) },
      )
  }

  /* *Don't save*: a package that keeps a draft drops it, or it would be back. */
  var discard = null

  listeners.discard = function () {
    var done = function () { tell('window.discarded') }
    Promise.resolve().then(function () { return discard && discard() }).then(done, done)
  }

  window.bw = {
    ready: function () { return call('ready') },
    setTitle: function (title) { return call('setTitle', { title: title }) },
    close: function () { return call('close') },
    alert: function (text, kind, buttons) {
      return call('alert', { text: text, kind: kind, buttons: buttons })
    },
    setMenus: setMenus,
    popupMenu: popupMenu,
    setDirty: setDirty,
    onSave: function (fn) {
      saver = typeof fn === 'function' ? fn : null
      if (dirty) tell('window.dirty', { dirty: true, canSave: !!saver })
    },
    onDiscard: function (fn) { discard = typeof fn === 'function' ? fn : null },
    // The desktop's own file panel. What it resolves to -- { path, name }, or
    // null -- is the one file the user picked, which bw.fs can then reach.
    // `types` narrows it to some of the package's own, as for an export.
    openPanel: function (options) { return call('documents.open', { types: options && options.types }) },
    savePanel: function (name, options) {
      return call('documents.save', { name: name, types: options && options.types })
    },
    fs: {
      read: function (path) { return call('fs.read', { path: path }) },
      write: function (path, content) { return call('fs.write', { path: path, content: content }) },
      list: function (path) { return call('fs.list', { path: path }) },
      remove: function (path) { return call('fs.remove', { path: path }) },
    },
    // BeanWeb Pro only: the package's own service, reached through the Pro
    // server's gateway signed in as the user. A guest cannot fetch() -- its
    // CSP says connect-src 'none' -- so this is the only way out.
    api: {
      request: function (method, path, body, contentType) {
        return call('api.request', { method: method, path: path, body: body, contentType: contentType })
      },
      json: function (method, path, data) {
        var body = data === undefined ? undefined : JSON.stringify(data)
        return call('api.request', { method: method, path: path, body: body, contentType: 'application/json' })
          .then(function (res) {
            var parsed = null
            try { parsed = res.body ? JSON.parse(res.body) : null } catch (e) { parsed = null }
            if (res.status >= 400) {
              var err = new Error((parsed && parsed.error) || ('The service said ' + res.status + '.'))
              err.status = res.status
              throw err
            }
            return parsed
          })
      },
      get: function (path) { return window.bw.api.json('GET', path) },
      post: function (path, data) { return window.bw.api.json('POST', path, data) },
      put: function (path, data) { return window.bw.api.json('PUT', path, data) },
      patch: function (path, data) { return window.bw.api.json('PATCH', path, data) },
      del: function (path) { return window.bw.api.json('DELETE', path) },
    },
  }
})()
