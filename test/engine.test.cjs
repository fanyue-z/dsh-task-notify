'use strict'

/*
 * Small offline harness for lib/client.js's reminder engine.
 *
 * It loads the real browser bundle inside a vm with a tiny React/DOM mock,
 * then drives DSH's session-status + reading snapshots by hand. No Electron,
 * no network, no DSH install needed:
 *
 *   node test/engine.test.js
 */

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')

function createHarness(options = {}) {
  // ---- optional virtual clock (v2 collapse / polling tests) ----------------
  // With fakeTimers:true the plugin's setTimeout/clearTimeout/Date.now are a
  // manual clock, so 60s folding and 1.5s polling can be tested without waiting.
  const fake = !!options.fakeTimers
  const clock = {
    now: typeof options.startTime === 'number' ? options.startTime : 1700000000000,
    seq: 1,
    timers: new Map(),
  }
  function fakeSetTimeout(fn, delay, ...args) {
    const id = clock.seq++
    clock.timers.set(id, { id, fn, args, at: clock.now + Math.max(0, Number(delay) || 0) })
    return id
  }
  function fakeClearTimeout(id) { clock.timers.delete(id) }
  function advance(ms) {
    if (!fake) throw new Error('advance() needs createHarness({ fakeTimers: true })')
    const target = clock.now + Math.max(0, Number(ms) || 0)
    let guard = 0
    for (;;) {
      let next = null
      for (const t of clock.timers.values()) {
        if (t.at > target) continue
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
      }
      if (!next) break
      clock.timers.delete(next.id)
      clock.now = next.at
      next.fn(...next.args)
      if (++guard > 100000) throw new Error('fake timer loop')
    }
    clock.now = target
  }

  // ---- event targets (window blur/focus, document visibilitychange) --------
  function makeEventTarget() {
    const map = new Map()
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set())
        map.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        const s = map.get(type)
        if (s) s.delete(fn)
      },
      dispatch(type, evt) {
        for (const fn of Array.from(map.get(type) || [])) fn(evt || { type })
      },
      listenerCount(type) { return (map.get(type) || new Set()).size },
    }
  }
  const winEvents = makeEventTarget()
  const docEvents = makeEventTarget()
  let windowFocused = options.focused !== false
  let visibility = 'visible'
  let reducedMotion = !!options.reducedMotion

  const notifications = []
  class NotificationMock {
    constructor(title, opts) {
      this.title = title
      this.opts = opts
      this.closed = false
      notifications.push(this)
    }
    close() { this.closed = true }
  }
  NotificationMock.permission = 'granted'
  NotificationMock.requestPermission = () => Promise.resolve('granted')

  const list = {
    phase: 'ready',
    ids: [],
    byId: {},
  }
  const listSubs = new Set()
  const sessions = {
    list: {
      getSnapshot: () => list,
      subscribe(fn) { listSubs.add(fn); return () => listSubs.delete(fn) },
    },
  }

  let statusMap = new Map()
  const statusSubs = new Set()
  let ready = true
  const readySubs = new Set()
  const readSubs = new Set()
  const reading = {
    ready: true,
    items: {},
    get() { return { items: this.items, ready: this.ready } },
  }

  const status = {
    getSnapshot: () => statusMap,
    subscribe(fn) { statusSubs.add(fn); return () => statusSubs.delete(fn) },
    readingReady: {
      getSnapshot: () => ready,
      subscribe(fn) { readySubs.add(fn); return () => readySubs.delete(fn) },
    },
    reading: {
      state: {
        getSnapshot: () => reading.get(),
        subscribe(fn) { readSubs.add(fn); return () => readSubs.delete(fn) },
      },
    },
  }

  function flush(subs) { for (const fn of Array.from(subs)) fn() }

  function addSession(id, row = {}) {
    if (!list.ids.includes(id)) list.ids.push(id)
    list.byId[id] = Object.assign({
      id,
      title: '测试会话 ' + id,
      origin: 'user',
      retainedBy: { mainView: 0 },
    }, row)
    flush(listSubs)
  }

  // v2: session switch/removal. Drops the session from the list snapshot and
  // re-publishes so the engine can clean reminders, timers and pollers.
  function removeSession(id) {
    list.ids = list.ids.filter((x) => x !== id)
    delete list.byId[id]
    flush(listSubs)
  }

  // DSH's main view retains one focused conversation (retainedBy.mainView).
  // Switching it must only fold reminders since v0.2.3; it never removes them.
  function showSession(id) {
    for (const key of Object.keys(list.byId)) {
      const row = list.byId[key]
      if (!row || !row.retainedBy) continue
      list.byId[key] = Object.assign({}, row, {
        retainedBy: Object.assign({}, row.retainedBy, { mainView: key === id ? 1 : 0 }),
      })
    }
    flush(listSubs)
  }

  // Mirrors DSH's publishStatus: unread/failed are false for the focused main view.
  function setStatus(id, patch) {
    const cur = statusMap.get(id) || {
      running: false,
      pendingInteraction: undefined,
      completionUnread: false,
      completionFailed: false,
    }
    statusMap = new Map(statusMap)
    statusMap.set(id, Object.assign({}, cur, patch))
    flush(statusSubs)
  }

  function setReading(id, patch) {
    const prev = reading.items[id] || {
      sessionId: id, completedTurn: 0, failed: false, readTurn: 0, manualUnread: false,
    }
    reading.items = Object.assign({}, reading.items, { [id]: Object.assign({}, prev, patch) })
    flush(readSubs)
  }

  function setReady(value) {
    ready = value
    reading.ready = value
    flush(readySubs)
    flush(readSubs)
  }

  const slots = {}
  let dispose = null
  const opened = []
  const ctx = {
    slots: {
      inject(name, fn) { fn() },
      register(meta, component) {
        slots[meta.name] = component
        return () => {}
      },
    },
    sessions,
    uiSession: { sessionStatus: status },
    uiWorkspace: { openSession(id) { opened.push(id) } },
    effect(fn) { dispose = fn() },
  }

  const windowMock = {
    __ModuleLoader__: { load(def) { windowMock.def = def } },
    addEventListener(type, fn) { winEvents.addEventListener(type, fn) },
    removeEventListener(type, fn) { winEvents.removeEventListener(type, fn) },
    focus() {},
    matchMedia(query) {
      return {
        matches: reducedMotion && /prefers-reduced-motion/.test(String(query)),
        media: String(query),
        addEventListener() {},
        removeEventListener() {},
      }
    },
  }
  const documentMock = {
    get visibilityState() { return visibility },
    hasFocus: () => windowFocused,
    addEventListener(type, fn) { docEvents.addEventListener(type, fn) },
    removeEventListener(type, fn) { docEvents.removeEventListener(type, fn) },
    createElement: () => ({}),
  }
  const ReactMock = {
    createElement(type, props, ...children) {
      return { type, props: Object.assign({}, props || {}, { children }) }
    },
    useState(initial) { return [initial, () => {}] },
    useEffect() {},
  }

  const localStorageMock = {
    store: options.storage ? Object.assign({}, options.storage) : {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null },
    setItem(k, v) { this.store[k] = String(v) },
  }
  const sandbox = {
    window: windowMock,
    document: documentMock,
    navigator: { language: 'zh-CN' },
    localStorage: localStorageMock,
    Notification: NotificationMock,
    console,
    setInterval,
    clearInterval,
    setTimeout: fake ? fakeSetTimeout : setTimeout,
    clearTimeout: fake ? fakeClearTimeout : clearTimeout,
    AbortController,
    TextEncoder,
  }
  if (typeof options.fetch === 'function') sandbox.fetch = options.fetch
  if (fake) sandbox.Date = { now: () => clock.now }
  else if (typeof options.now === 'function') sandbox.Date = { now: options.now }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-notify-cards/lib/client.js' })
  const factory = windowMock.def.factory
  const plugin = factory((name) => {
    if (name === 'react') return ReactMock
    throw new Error('unexpected require: ' + name)
  })
  plugin.apply(ctx)

  const Overlay = slots['shell.overlay']

  function toasts() {
    const out = []
    const tree = Overlay()
    ;(function walk(node) {
      if (!node) return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node !== 'object') return
      const p = node.props || {}
      if (p.t && p.t.id !== undefined && typeof p.t.type === 'string') { out.push(p.t); return }
      walk(p.children)
    })(tree)
    return out
  }

  function ofType(type) { return toasts().filter((t) => t.type === type) }
  function close() { if (typeof dispose === 'function') dispose() }
  function blurWindow() {
    windowFocused = false
    winEvents.dispatch('blur', { type: 'blur' })
  }
  function focusWindow() {
    windowFocused = true
    winEvents.dispatch('focus', { type: 'focus' })
  }
  function hidePage() {
    visibility = 'hidden'
    docEvents.dispatch('visibilitychange', { type: 'visibilitychange' })
  }
  function showPage() {
    visibility = 'visible'
    docEvents.dispatch('visibilitychange', { type: 'visibilitychange' })
  }
  function setReducedMotion(v) { reducedMotion = !!v }
  function now() { return fake ? clock.now : Date.now() }

  return {
    addSession, removeSession, showSession, setStatus, setReading, setReady, toasts, ofType, notifications,
    reading, close, slots, opened, statusSnapshot: () => statusMap,
    notificationClass: NotificationMock,
    window: windowMock, document: documentMock, localStorage: localStorageMock,
    blurWindow, focusWindow, hidePage, showPage, setReducedMotion, advance, now,
    fakeTimers: fake,
    pendingTimers: () => clock.timers.size,
    listenerCounts: () => ({ win: winEvents, doc: docEvents }),
  }
}

// ---------------------------------------------------------------- scenarios

const results = []
let failedCount = 0
function step(name, fn) {
  try {
    fn()
    results.push('PASS ' + name)
  } catch (err) {
    failedCount += 1
    results.push('FAIL ' + name + ' :: ' + err.message)
  }
}

async function astep(name, fn) {
  try {
    await fn()
    results.push('PASS ' + name)
  } catch (err) {
    failedCount += 1
    const where = String(err.stack || '').split('\n').find((line) => line.indexOf('engine.test.cjs') !== -1)
    results.push('FAIL ' + name + ' :: ' + err.message + (where ? ' [' + where.trim() + ']' : ''))
  }
}

function microtasks(rounds = 8) {
  return new Promise((resolve) => {
    let n = 0
    function tick() {
      n += 1
      if (n >= rounds) { setImmediate(resolve); return }
      Promise.resolve().then(tick)
    }
    tick()
  })
}

function teamFetch(getBody) {
  const calls = []
  const mock = function (url, init) {
    calls.push({ url, init })
    return Promise.resolve().then(() => {
      const body = getBody(url, init)
      if (body === 'FAIL') throw new Error('network down')
      return {
        ok: !(body && body.ok === false),
        status: body && body.ok === false ? 500 : 200,
        json: () => Promise.resolve(body && body.ok === false ? {} : body),
      }
    })
  }
  mock.calls = calls
  return mock
}

function runComplete(h, id, failed = false) {
  const turn = ((h.reading.items[id] && h.reading.items[id].completedTurn) || 0) + 1
  h.setStatus(id, { running: true })
  h.setReading(id, { completedTurn: turn, failed })
  h.setStatus(id, { running: false })
}

// A) Error while the conversation is focused and visible. DSH reports
//    completionUnread=false / completionFailed=false here; the Host reading
//    record still carries failed=true for that exact turn.
step('error notification while focused (red/error card)', () => {
  const h = createHarness()
  h.addSession('A', { retainedBy: { mainView: 1 } })
  h.setStatus('A', { running: true, completionUnread: false, completionFailed: false })
  h.setReading('A', { completedTurn: 1, failed: false })
  // baseline is created lazily by the engine's initial applyState()
  // Start a new turn: reading frame arrives, then running stops.
  h.setStatus('A', { running: true, completionUnread: false, completionFailed: false })
  h.setReading('A', { completedTurn: 2, failed: true })
  assert.equal(h.ofType('error').length, 0, 'waits for running to stop')
  h.setStatus('A', { running: false, completionUnread: false, completionFailed: false })
  const errs = h.ofType('error')
  assert.equal(errs.length, 1)
  assert.equal(errs[0].sticky, true)
  assert.equal(errs[0].ttl, null, 'error card waits for the user instead of timing out')
  assert.match(errs[0].heading, /运行出现异常/)
  assert.match(errs[0].detail, /执行中断或出错/)
  assert.equal(h.ofType('done').length, 0)
  // Focused session should not additionally fire an OS toast.
  assert.equal(h.notifications.length, 0)
  // Re-emitting the same snapshot must not duplicate the card.
  h.setStatus('A', { running: false, completionUnread: false, completionFailed: false })
  assert.equal(h.ofType('error').length, 1)
  h.close()
})

// B) Normal completion while focused -> green done card, not error.
//    The public reading record only carries a boolean `failed`, so a turn can
//    end without an error because it truly completed OR because the user
//    cancelled/blocked it. The green card must therefore stay neutral.
step('completion notification while focused (green/done card)', () => {
  const h = createHarness()
  h.addSession('B', { retainedBy: { mainView: 1 } })
  h.setStatus('B', { running: true })
  h.setReading('B', { completedTurn: 3, failed: false })
  h.setReading('B', { completedTurn: 4, failed: false })
  h.setStatus('B', { running: false })
  const dones = h.ofType('done')
  assert.equal(dones.length, 1)
  assert.equal(dones[0].sticky, true)
  assert.equal(dones[0].ttl, null, 'done card waits for the user instead of timing out')
  assert.match(dones[0].heading, /运行已结束/)
  assert.equal(h.ofType('error').length, 0)
  assert.equal(h.notifications.length, 0)
  h.close()
})

// C) Running=false arrives before the Host reading frame: must wait for
//    the authoritative failure verdict rather than classifying success.
step('reading frame after running=false still classifies error', () => {
  const h = createHarness()
  h.addSession('C', { retainedBy: { mainView: 1 } })
  h.setReading('C', { completedTurn: 1, failed: false })
  h.setStatus('C', { running: true })
  h.setStatus('C', { running: false, completionUnread: false, completionFailed: false })
  assert.equal(h.toasts().length, 0, 'no premature success before reading frame')
  h.setReading('C', { completedTurn: 2, failed: true })
  assert.equal(h.ofType('error').length, 1)
  assert.equal(h.ofType('done').length, 0)
  h.close()
})

// D) Approval confirmation -> sticky amber card; clear on answer; then a
//    done card when that same turn eventually finishes.
step('approval pending -> sticky confirm card, cleared and followed by done', () => {
  const h = createHarness()
  h.addSession('D')
  h.setStatus('D', { running: true })
  h.setReading('D', { completedTurn: 0, failed: false })
  h.setStatus('D', {
    running: true,
    pendingInteraction: { key: 'approval-1', kind: 'approval', toolName: 'bash', reason: '运行测试命令' },
  })
  const confirms = h.ofType('confirm')
  assert.equal(confirms.length, 1)
  assert.equal(confirms[0].sticky, true)
  assert.equal(confirms[0].ttl, null)
  assert.match(confirms[0].detail, /bash/)
  assert.equal(h.ofType('done').length, 0)
  // DSH sends a real OS notification when the session is not focused.
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].title, /需要授权/)

  // User answered: pending clears, the turn is still running.
  h.setStatus('D', { running: true, pendingInteraction: undefined })
  assert.equal(h.ofType('confirm').length, 0)

  // Turn ends successfully.
  h.setReading('D', { completedTurn: 1, failed: false })
  h.setStatus('D', { running: false })
  assert.equal(h.ofType('done').length, 1)
  h.close()
})

// E) Pending question -> confirm card, and turn finishing while pending
//    waits until the pending interaction is cleared.
step('turn finishing during pending waits for confirmation to clear', () => {
  const h = createHarness()
  h.addSession('E')
  h.setStatus('E', { running: true })
  h.setReading('E', { completedTurn: 0, failed: false })
  h.setStatus('E', {
    running: true,
    pendingInteraction: { key: 'q-1', kind: 'question', questions: [{ question: '选哪个方案？' }, { question: '继续吗？' }] },
  })
  const confirms = h.ofType('confirm')
  assert.equal(confirms.length, 1)
  assert.match(confirms[0].detail, /选哪个方案/)
  assert.match(confirms[0].detail, /2 个问题/)

  h.setReading('E', { completedTurn: 1, failed: false })
  assert.equal(h.ofType('done').length, 0, 'pending must not be overlapped by done card')
  h.setStatus('E', { running: false, pendingInteraction: undefined })
  assert.equal(h.ofType('confirm').length, 0)
  assert.equal(h.ofType('done').length, 1)
  h.close()
})

// F) A historical completion present at baseline / reconnect must not
//    replay as a new toast.
step('startup and reconnect baselines replay nothing', () => {
  const h = createHarness()
  h.addSession('F')
  h.setReading('F', { completedTurn: 7, failed: true })
  h.setStatus('F', { running: false, completionUnread: true, completionFailed: true })
  assert.equal(h.toasts().length, 0, 'baseline seeded silently')

  h.setReady(false)
  // Completed while disconnected.
  h.setReading('F', { completedTurn: 8, failed: true })
  h.setStatus('F', { running: false, completionUnread: true, completionFailed: true })
  h.setReady(true)
  assert.equal(h.toasts().length, 0, 'reconnect baseline seeded silently')

  // A real completion after reconnect still notifies.
  h.setStatus('F', { running: true, completionUnread: false, completionFailed: false })
  h.setReading('F', { completedTurn: 9, failed: false })
  h.setStatus('F', { running: false, completionUnread: false, completionFailed: false })
  assert.equal(h.ofType('done').length, 1)
  h.close()
})

// G) Subagent sessions stay silent; their parent conversation reports.
step('subagent catalog rows are ignored', () => {
  const h = createHarness()
  h.addSession('G', { origin: 'subagent' })
  h.setStatus('G', { running: true })
  h.setReading('G', { completedTurn: 0 })
  h.setReading('G', { completedTurn: 1, failed: true })
  h.setStatus('G', { running: false, completionUnread: true, completionFailed: true })
  assert.equal(h.toasts().length, 0)
  h.close()
})

// H) Background session: both the green card and an OS notification.
step('background completion fires OS notification with distinct title', () => {
  const h = createHarness()
  h.addSession('H')
  h.setStatus('H', { running: true })
  h.setReading('H', { completedTurn: 0 })
  h.setReading('H', { completedTurn: 1, failed: false })
  h.setStatus('H', { running: false, completionUnread: true, completionFailed: false })
  assert.equal(h.ofType('done').length, 1)
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0].title, /运行结束/)
  h.close()
})

// Expand the minimal React element tree produced by the mock so the real
// card markup (buttons and labels) can be inspected without a DOM.
function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(Object.assign({}, node.props)))
  const props = Object.assign({}, node.props)
  if (props.children !== undefined) props.children = expand(props.children)
  return { type: node.type, props }
}
function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, out)); return out }
  if (pred(node)) out.push(node)
  findAll(node.props && node.props.children, pred, out)
  return out
}
function hasClass(node, cls) {
  const c = node && node.props && node.props.className
  return typeof c === 'string' && c.split(/\s+/).includes(cls)
}
function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props && node.props.children)
}

// I) Every card kind has a "已读" button in its footer. It dismisses only the
//    in-app reminder (and its OS twin) and never opens the session or touches
//    DSH's own read/unread or pending state.
step('all cards have a 已读 button that dismisses without touching DSH read state', () => {
  const h = createHarness()
  h.addSession('I-done', { retainedBy: { mainView: 1 } })
  h.setStatus('I-done', { running: true })
  h.setReading('I-done', { completedTurn: 0, failed: false })
  h.setReading('I-done', { completedTurn: 1, failed: false })
  h.setStatus('I-done', { running: false })

  h.addSession('I-confirm')
  h.setStatus('I-confirm', { running: true })
  h.setReading('I-confirm', { completedTurn: 0, failed: false })
  h.setStatus('I-confirm', {
    running: true,
    pendingInteraction: { key: 'approval-read-1', kind: 'approval', toolName: 'bash', reason: '等待授权' },
  })

  h.addSession('I-error', { retainedBy: { mainView: 1 } })
  h.setStatus('I-error', { running: true })
  h.setReading('I-error', { completedTurn: 0, failed: false })
  h.setReading('I-error', { completedTurn: 1, failed: true })
  h.setStatus('I-error', { running: false })

  assert.equal(h.ofType('done').length, 1)
  assert.equal(h.ofType('confirm').length, 1)
  assert.equal(h.ofType('error').length, 1)

  const tree = expand(h.slots['shell.overlay']())
  const cards = findAll(tree, (n) => hasClass(n, 'dtn-card'))
  assert.equal(cards.length, 3)
  const buttons = {}
  for (const type of ['done', 'confirm', 'error']) {
    const card = cards.find((n) => hasClass(n, 'dtn-card-' + type))
    assert.ok(card, type + ' card is rendered')
    const read = findAll(card, (n) => hasClass(n, 'dtn-read'))
    assert.equal(read.length, 1, type + ' has exactly one read button')
    assert.equal(read[0].type, 'button')
    assert.equal(textOf(read[0]), '已读')
    assert.equal(findAll(card, (n) => hasClass(n, 'dtn-action')).length, 1, type + ' keeps its primary action')
    assert.equal(findAll(card, (n) => hasClass(n, 'dtn-progress')).length, 0, type + ' has no countdown bar')
    buttons[type] = read[0]
  }

  const beforeReading = JSON.stringify(h.reading.items)
  const beforeStatus = JSON.stringify(Array.from(h.statusSnapshot().entries()))
  for (const type of ['done', 'confirm', 'error']) {
    const evt = { stopped: false, stopPropagation() { this.stopped = true } }
    buttons[type].props.onClick(evt)
    assert.equal(evt.stopped, true, 'read click must not bubble to the card')
  }
  assert.equal(h.toasts().length, 0, 'clicking 已读 dismisses all reminder cards')
  assert.equal(h.opened.length, 0, 'clicking 已读 never opens the session')
  assert.equal(JSON.stringify(h.reading.items), beforeReading, 'DSH reading records are untouched')
  assert.equal(JSON.stringify(Array.from(h.statusSnapshot().entries())), beforeStatus, 'DSH status/pending is untouched')

  // The same pending request must stay dismissed after an unrelated status
  // republish; a genuinely new pending request notifies again.
  h.setStatus('I-confirm', { running: true })
  assert.equal(h.ofType('confirm').length, 0, 'read card stays dismissed for the same pending key')
  h.setStatus('I-confirm', { pendingInteraction: undefined })
  h.setStatus('I-confirm', {
    pendingInteraction: { key: 'approval-read-2', kind: 'approval', toolName: 'bash', reason: '新的请求' },
  })
  assert.equal(h.ofType('confirm').length, 1, 'a new pending request notifies again')
  h.setStatus('I-done', { running: false })
  assert.equal(h.ofType('done').length, 0, 'a read done card does not reappear for the same turn')
  h.close()
})

// J) All three cards share one fixed footprint; only their accents differ.
step('all three card faces share one fixed 360x208 shell', () => {
  const base = SOURCE.match(/\.dtn-card\{([^}]*)\}/)
  assert.ok(base)
  assert.match(base[1], /width:360px/)
  assert.match(base[1], /height:208px/)
  assert.match(base[1], /display:flex/)
  assert.match(base[1], /flex-direction:column/)
  assert.match(base[1], /flex:0 0 auto/, 'cards keep their height inside the scrollable reminder column')
  for (const type of ['done', 'confirm', 'error']) {
    const rule = SOURCE.match(new RegExp('\\.dtn-card-' + type + '\\{([^}]*)\\}'))
    assert.ok(rule, type + ' rule exists')
    assert.doesNotMatch(rule[1], /(?:^|;)\s*(?:width|height)\s*:/, type + ' must not override the shared footprint')
  }
  const foot = SOURCE.match(/\.dtn-foot\{([^}]*)\}/)
  assert.ok(foot)
  assert.match(foot[1], /margin-top:auto/, 'footers sit on the same bottom edge')
})

// K) Persistence: all kinds wait for a click; a burst of reminders is never
//    silently evicted by a card cap, and the stack scrolls when it gets long.
step('all reminder kinds persist until clicked and overflow cards are kept', () => {
  const h = createHarness()
  for (let i = 0; i < 5; i++) {
    const id = 'K-' + i
    h.addSession(id, { retainedBy: { mainView: i } })
    h.setStatus(id, { running: true })
    h.setReading(id, { completedTurn: 0, failed: false })
    h.setReading(id, { completedTurn: 1, failed: false })
    h.setStatus(id, { running: false })
  }
  assert.equal(h.ofType('done').length, 5, 'all five reminders remain until clicked')
  assert.ok(h.toasts().every((t) => t.sticky === true && t.ttl === null))
  const tree = expand(h.slots['shell.overlay']())
  assert.equal(findAll(tree, (n) => hasClass(n, 'dtn-card')).length, 5)
  assert.equal(findAll(tree, (n) => hasClass(n, 'dtn-progress')).length, 0)
  const reads = findAll(tree, (n) => hasClass(n, 'dtn-read'))
  assert.equal(reads.length, 5)
  reads[0].props.onClick({ stopPropagation() {} })
  assert.equal(h.toasts().length, 4, 'only the reminder the user clicked goes away')
  assert.doesNotMatch(SOURCE, /\.dtn-progress|startTicker|const TTL\b/, 'no countdown/ticker code remains')
  const stack = SOURCE.match(/\.dtn-stack\{([^}]*)\}/)
  assert.ok(stack)
  assert.match(stack[1], /overflow-y:auto/, 'a long reminder list scrolls instead of hiding cards')
  h.close()
})

const TEAM_RUNNING = {
  teams: [{
    teamId: 'team-1', name: 'team', phase: 'running',
    members: [{ name: 'worker', status: 'working', activity: 'working' }],
    tasks: [{ id: 't1', status: 'in_progress' }],
  }],
}
const TEAM_DONE = {
  teams: [{
    teamId: 'team-1', name: 'team', phase: 'running',
    members: [{ name: 'worker', status: 'idle', activity: 'idle' }],
    tasks: [{ id: 't1', status: 'completed' }],
  }],
}
const TEAM_REVIEW = {
  teams: [{
    teamId: 'team-1', name: 'team', phase: 'staged', planReviewState: 'awaiting_review',
    members: [{ name: 'worker', status: 'idle', activity: 'idle' }],
    tasks: [{ id: 't1', status: 'pending' }],
  }],
}
const TEAM_FEEDBACK = {
  teams: [{
    teamId: 'team-1', name: 'team', phase: 'staged', planReviewState: 'awaiting_feedback',
    members: [{ name: 'worker', status: 'idle', activity: 'idle' }],
    tasks: [{ id: 't1', status: 'completed' }],
  }],
}
// A second staged plan from a different team — used by T4-7 to prove a stale
// watcher response for the first plan cannot clear the newer confirmation.
const TEAM_REVIEW_B = {
  teams: [{
    teamId: 'team-2', name: 'team-b', phase: 'staged', planReviewState: 'awaiting_review',
    members: [{ name: 'worker', status: 'idle', activity: 'idle' }],
    tasks: [{ id: 't1', status: 'pending' }],
  }],
}

;(async function runAsyncScenarios() {
  // L) While an AgentTeams team is working, captain turn ends (both normal and
  //    error) are internal progress and must not raise completion popups. Once
  //    every member is idle and every task is done, the next turn end notifies.
  await astep('AgentTeams running suppresses done/error; finished team notifies normally', async () => {
    let state = TEAM_RUNNING
    const fetchMock = teamFetch(() => state)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('L', { retainedBy: { mainView: 1 } })
    h.setStatus('L', { running: true })
    h.setReading('L', { completedTurn: 0, failed: false })
    runComplete(h, 'L')
    await microtasks()
    assert.equal(fetchMock.calls.length, 1)
    assert.equal(fetchMock.calls[0].url, '/plugins/dsh-agent-teams/state?session=L&summary=1')
    assert.equal(h.toasts().length, 0, 'running team produces no reminder')

    runComplete(h, 'L', true)
    await microtasks()
    assert.equal(h.toasts().length, 0, 'error while team is running is also internal')

    state = TEAM_DONE
    runComplete(h, 'L')
    await microtasks()
    assert.equal(h.ofType('done').length, 1, 'finished team lets the normal done reminder through')
    assert.equal(h.ofType('error').length, 0)
    assert.equal(fetchMock.calls.length, 3)
    h.close()
  })

  // M) A staged plan awaiting review is the one team state that needs the user.
  //    It gets the distinct amber confirmation card (not done), is de-duplicated
  //    for the same team+state, and stays dismissed after "已读".
  await astep('AgentTeams staged plan asks for review once and uses the confirmation card', async () => {
    let state = TEAM_REVIEW
    const fetchMock = teamFetch(() => state)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('M', { title: '团队方案会话', retainedBy: { mainView: 2 } })
    h.setStatus('M', { running: true })
    h.setReading('M', { completedTurn: 0, failed: false })
    runComplete(h, 'M')
    await microtasks()
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1)
    assert.equal(confirms[0].source, 'team')
    assert.equal(confirms[0].sticky, true)
    assert.match(confirms[0].heading, /团队方案待你确认/)
    assert.match(confirms[0].detail, /AgentTeams 已暂存计划/)
    assert.equal(h.ofType('done').length, 0)
    assert.equal(h.ofType('error').length, 0)

    // Republishing status and another completed-turn frame for the same staged
    // team must not stack duplicate confirmations.
    h.setStatus('M', { running: false })
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1)
    h.setReading('M', { completedTurn: 2 })
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1, 'same team + review state is de-duplicated')

    const tree = expand(h.slots['shell.overlay']())
    const read = findAll(tree, (n) => hasClass(n, 'dtn-read'))[0]
    assert.ok(read)
    read.props.onClick({ stopPropagation() {} })
    assert.equal(h.toasts().length, 0, '已读 dismisses the team confirmation')

    // Still the same staged review: it stays dismissed until the team state
    // actually changes.
    h.setReading('M', { completedTurn: 3 })
    await microtasks()
    assert.equal(h.ofType('confirm').length, 0, 'dismissed team review does not reappear for the same state')
    h.close()
  })

  // N) Internal staged revision and paused/halted teams are suppressed too.
  await astep('AgentTeams awaiting_feedback, paused and halted states are silent', async () => {
    let state = TEAM_FEEDBACK
    const fetchMock = teamFetch(() => state)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('N', { retainedBy: { mainView: 3 } })
    h.setStatus('N', { running: true })
    h.setReading('N', { completedTurn: 0, failed: false })
    runComplete(h, 'N')
    await microtasks()
    assert.equal(h.toasts().length, 0, 'awaiting_feedback is the captain revising, not a user confirmation')

    state = { teams: [{ teamId: 'team-1', phase: 'running', runtimeControl: { status: 'paused' }, members: [{ status: 'working', activity: 'working' }], tasks: [] }] }
    runComplete(h, 'N', true)
    await microtasks()
    assert.equal(h.toasts().length, 0, 'paused team is silent even for an error turn end')

    state = { teams: [{ teamId: 'team-1', phase: 'running', halted: true, members: [{ status: 'working' }], tasks: [] }] }
    runComplete(h, 'N')
    await microtasks()
    assert.equal(h.toasts().length, 0, 'halted team is silent')
    h.close()
  })

  // O) DSH's own pending confirmation (approval/ask/plan) still comes through
  //    while a team runs; it uses the generic confirmation card and does not get
  //    swallowed by the team gate. Once answered, team internals stay silent.
  await astep('pending DSH confirmation still shows while a team is active', async () => {
    const fetchMock = teamFetch(() => TEAM_RUNNING)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('O', { retainedBy: { mainView: 4 } })
    h.setStatus('O', { running: true })
    h.setStatus('O', {
      pendingInteraction: { key: 'approval-team-1', kind: 'approval', toolName: 'bash', reason: '团队需要执行命令' },
    })
    await microtasks()
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'generic pending confirmation is still shown')
    assert.equal(confirms[0].source, null, 'not marked as a team-plan confirmation')
    assert.doesNotMatch(confirms[0].heading, /团队方案待你确认/)
    assert.match(confirms[0].heading, /需要你授权|需要你确认/)
    assert.equal(fetchMock.calls.length, 0, 'pending confirmations do not wait for team-state fetch')

    h.setStatus('O', { pendingInteraction: undefined })
    assert.equal(h.ofType('confirm').length, 0, 'answering clears the generic confirmation')
    runComplete(h, 'O')
    await microtasks()
    assert.equal(h.toasts().length, 0, 'following internal completion stays silent')
    assert.equal(fetchMock.calls.length, 1)
    h.close()
  })

  // P) Any AgentTeams route failure fails open to the ordinary reminder, so a
  //    missing/broken team plugin never silences notifications. A slow fetch
  //    that resolves after a new turn has started is discarded.
  await astep('team state failure fails open and stale async results are discarded', async () => {
    const h1 = createHarness({ fetch: teamFetch(() => 'FAIL') })
    h1.addSession('P1', { retainedBy: { mainView: 5 } })
    h1.setStatus('P1', { running: true })
    h1.setReading('P1', { completedTurn: 0, failed: false })
    runComplete(h1, 'P1')
    await microtasks()
    assert.equal(h1.ofType('done').length, 1, 'network failure falls back to normal done reminder')
    h1.close()

    const h2 = createHarness({ fetch: teamFetch(() => ({ ok: false })) })
    h2.addSession('P2', { retainedBy: { mainView: 6 } })
    h2.setStatus('P2', { running: true })
    h2.setReading('P2', { completedTurn: 0, failed: false })
    runComplete(h2, 'P2', true)
    await microtasks()
    assert.equal(h2.ofType('error').length, 1, 'non-2xx state response falls back to normal error reminder')
    h2.close()

    let resolveFetch = null
    const slowFetch = function () {
      return new Promise((resolve) => {
        resolveFetch = function () {
          resolve({ ok: true, status: 200, json: () => Promise.resolve({ teams: [] }) })
        }
      })
    }
    const h3 = createHarness({ fetch: slowFetch })
    h3.addSession('P3', { retainedBy: { mainView: 7 } })
    h3.setStatus('P3', { running: true })
    h3.setReading('P3', { completedTurn: 0, failed: false })
    runComplete(h3, 'P3')
    await microtasks()
    assert.ok(resolveFetch, 'completion requested team state')
    h3.setStatus('P3', { running: true })
    resolveFetch()
    await microtasks()
    assert.equal(h3.ofType('done').length, 0, 'late result cannot notify after a new turn started')
    assert.equal(h3.toasts().length, 0)
    h3.close()
  })

  // Q) A sticky team-plan card is rechecked while visible: after the user
  //    approves the plan (team becomes running), the stale "待确认" card is
  //    removed automatically instead of waiting for another click.
  await astep('stale team-plan confirmation clears automatically after approval', async () => {
    let state = TEAM_REVIEW
    const fetchMock = teamFetch(() => state)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('Q', { retainedBy: { mainView: 8 } })
    h.setStatus('Q', { running: true })
    h.setReading('Q', { completedTurn: 0, failed: false })
    runComplete(h, 'Q')
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1)
    state = TEAM_RUNNING
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.equal(h.ofType('confirm').length, 0, 'approved plan confirmation disappears')
    assert.ok(fetchMock.calls.length >= 2, 'watcher re-fetched team state')
    h.close()
  })

  // R) Reloading/reconnecting must not replay historical unread completions.
  //    DSH may deliver session status entries one by one after the plugin is
  //    already running; a first-seen entry with completionUnread=true during
  //    the startup baseline is adopted silently. After the baseline, a new
  //    short completion still notifies through the isNew fallback.
  await astep('startup baseline silently adopts late historical unread entries', async () => {
    let now = 100000
    const h = createHarness({ now: () => now })
    now += 500
    h.addSession('R-old', { retainedBy: { mainView: 9 } })
    h.setStatus('R-old', { running: false, completionUnread: true })
    h.setReading('R-old', { completedTurn: 4, failed: false })
    await microtasks()
    assert.equal(h.toasts().length, 0, 'late historical unread inside baseline is silent')

    now += 7000
    h.setStatus('R-old', { completionUnread: true })
    await microtasks()
    assert.equal(h.toasts().length, 0, 'silently adopted entry stays silent after baseline')

    h.addSession('R-new', { retainedBy: { mainView: 10 } })
    h.setStatus('R-new', { running: false, completionUnread: true })
    await microtasks()
    assert.equal(h.ofType('done').length, 1, 'new short completion after baseline still notifies')
    h.close()
  })

  // S) Reconnecting resets the baseline too: a status frame trickling in after
  //    readingReady is restored is still treated as history and stays silent.
  await astep('reconnect baseline suppresses late historical unread after ready', async () => {
    let now = 200000
    const h = createHarness({ now: () => now })
    h.addSession('S-reconnect', { retainedBy: { mainView: 11 } })
    h.setReady(false)
    now += 1000
    h.setReady(true)
    h.setStatus('S-reconnect', { running: false, completionUnread: true })
    h.setReading('S-reconnect', { completedTurn: 2, failed: false })
    await microtasks()
    assert.equal(h.toasts().length, 0, 'historical unread after reconnect is silent')
    now += 7000
    h.setStatus('S-reconnect', { completionUnread: true })
    await microtasks()
    assert.equal(h.toasts().length, 0, 'no delayed replay after reconnect baseline expires')
    h.close()
  })

  // T4-1) A turn that ends without an error may be a real completion, a user
  //    cancellation, or a blocked/interrupted stop — DSH's public record only
  //    carries a boolean `failed`. The green card must describe the event
  //    neutrally and never claim the task was completed.
  step('ended turn keeps neutral wording and never claims completion (T4-1)', () => {
    const h = createHarness()
    h.addSession('T4N', { retainedBy: { mainView: 1 } })
    h.setStatus('T4N', { running: true })
    h.setReading('T4N', { completedTurn: 1, failed: false })
    h.setStatus('T4N', { running: false, completionUnread: true, completionFailed: false })
    const dones = h.ofType('done')
    assert.equal(dones.length, 1)
    assert.equal(dones[0].heading, '运行已结束')
    assert.equal(dones[0].eyebrow, '运行结束')
    assert.ok(!/完成|成功/.test(dones[0].heading + ' ' + dones[0].eyebrow),
      'eyebrow/heading must not claim completion')
    assert.ok(!/已完成|成功/.test(dones[0].detail || ''), 'detail stays neutral')
    assert.ok(!/已完成|任务完成|成功/.test(dones[0].osTitle || ''), 'OS title stays neutral')
    assert.ok(!/已完成|任务完成|成功/.test(dones[0].osBody || ''), 'OS body stays neutral')
    assert.equal(h.ofType('error').length, 0)
    h.close()
  })

  // T4-2) Repeated completions/errors of DIFFERENT turns must not silently
  //    replace a still-visible card; one card per (session, kind, turn).
  //    Re-publishing the same finished turn stays deduplicated.
  step('different turns keep their own cards, same turn stays deduplicated (T4-2)', () => {
    const h = createHarness()
    h.addSession('T4M')
    runComplete(h, 'T4M')
    runComplete(h, 'T4M', true)
    runComplete(h, 'T4M')
    assert.equal(h.ofType('done').length, 2, 'two completed turns -> two done cards')
    assert.equal(h.ofType('error').length, 1, 'one errored turn -> one error card')
    h.setStatus('T4M', { running: false, completionUnread: false, completionFailed: false })
    assert.equal(h.ofType('done').length, 2, 'republished finished turn adds no card')
    assert.equal(h.ofType('error').length, 1)
    const tags = h.notifications.map((n) => n.opts && n.opts.tag)
    assert.ok(tags.includes('dtn-done-T4M-1'), 'turn 1 OS tag is per-turn, got ' + tags.join(','))
    assert.ok(tags.includes('dtn-error-T4M-2'), 'turn 2 OS tag is per-turn, got ' + tags.join(','))
    assert.ok(tags.includes('dtn-done-T4M-3'), 'turn 3 OS tag is per-turn, got ' + tags.join(','))
    h.close()
  })

  // T4-3) A pending confirmation that is STILL ACTIVE at startup/reconnect is
  //    not history: the baseline must announce it once (not stack duplicates
  //    of a card that already shows the same request key).
  step('reconnect baseline still announces an active pending once (T4-3)', () => {
    const h = createHarness()
    h.addSession('T4P')
    h.setReady(false)
    h.setStatus('T4P', {
      running: false,
      pendingInteraction: { key: 'approval-t4', kind: 'approval', toolName: 'bash', reason: '等待授权' },
    })
    h.setReady(true)
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'active pending must be announced at the baseline, got ' + confirms.length)
    assert.equal(confirms[0].requestKey, 'approval-t4', 'card carries its request key')
    h.setReady(false)
    h.setReady(true)
    assert.equal(h.ofType('confirm').length, 1, 'same request key is not announced twice')
    h.close()
  })

  // T4-4) A staged AgentTeams plan that was already awaiting review at the
  //    startup/reconnect baseline must still ask for review: the baseline
  //    probes team state once and arms the watcher.
  await astep('staged team plan waiting at the baseline is announced and watched (T4-4)', async () => {
    let state = TEAM_REVIEW
    const fetchMock = teamFetch(() => state)
    const h = createHarness({ fetch: fetchMock })
    h.addSession('T4T')
    h.setReady(false)
    h.setReady(true)
    await microtasks()
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'staged plan at the baseline asks for review, got ' + confirms.length)
    assert.equal(confirms[0].source, 'team')
    assert.ok(fetchMock.calls.length >= 1, 'baseline probed team state once, calls=' + fetchMock.calls.length)
    state = TEAM_RUNNING
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.equal(h.ofType('confirm').length, 0, 'baseline watcher cleared the card after approval')
    h.close()
  })

  // T4-5) A deferred Notification permission grant must not re-send OS
  //    notifications for cards the user already read/dismissed or after the
  //    engine was disposed; a grant while the card is visible still delivers.
  await astep('late permission grant cannot re-send after read or dispose (T4-5)', async () => {
    const mk = () => {
      const h = createHarness()
      const NM = h.notificationClass
      NM.permission = 'default'
      let resolvePerm = null
      NM.requestPermission = () => new Promise((res) => { resolvePerm = res })
      // A real browser flips Notification.permission to 'granted' when the
      // request promise resolves; emulate that here.
      return { h, resolve: () => { NM.permission = 'granted'; resolvePerm('granted') } }
    }
    const readDoneCard = (h) => {
      const tree = expand(h.slots['shell.overlay']())
      const read = findAll(tree, (n) => hasClass(n, 'dtn-read'))[0]
      read.props.onClick({ stopPropagation() {} })
    }

    // (a) card read before the grant arrives
    const a = mk()
    a.h.addSession('T4R1')
    a.h.setStatus('T4R1', { running: true })
    a.h.setReading('T4R1', { completedTurn: 1, failed: false })
    a.h.setStatus('T4R1', { running: false, completionUnread: true, completionFailed: false })
    assert.equal(a.h.ofType('done').length, 1)
    assert.equal(a.h.notifications.length, 0, 'permission=default defers the OS notification')
    readDoneCard(a.h)
    assert.equal(a.h.toasts().length, 0, 'card dismissed before the grant')
    a.resolve()
    await microtasks()
    assert.equal(a.h.notifications.length, 0, 'no OS notification after the card was read')
    a.h.close()

    // (b) engine disposed before the grant arrives
    const b = mk()
    b.h.addSession('T4R2')
    b.h.setStatus('T4R2', { running: true })
    b.h.setReading('T4R2', { completedTurn: 1, failed: false })
    b.h.setStatus('T4R2', { running: false, completionUnread: true, completionFailed: false })
    b.h.close()
    b.resolve()
    await microtasks()
    assert.equal(b.h.notifications.length, 0, 'no OS notification after dispose')

    // (c) grant while the card is still visible still delivers
    const c = mk()
    c.h.addSession('T4R3')
    c.h.setStatus('T4R3', { running: true })
    c.h.setReading('T4R3', { completedTurn: 1, failed: false })
    c.h.setStatus('T4R3', { running: false, completionUnread: true, completionFailed: false })
    assert.equal(c.h.ofType('done').length, 1)
    c.resolve()
    await microtasks()
    assert.equal(c.h.notifications.length, 1, 'grant while visible still sends the notification')
    c.h.close()
  })

  // T4-6) The team-plan watcher must re-arm after a failed/timed-out recheck
  //    instead of dying forever: once team state is reachable again and the
  //    plan is approved, the card is still cleared automatically.
  await astep('team-plan watcher re-arms after a failed recheck (T4-6)', async () => {
    let state = TEAM_REVIEW
    let mode = 'ok'
    const fetchMock = teamFetch(() => (mode === 'fail' ? 'FAIL' : state))
    const h = createHarness({ fetch: fetchMock })
    h.addSession('T4W')
    h.setStatus('T4W', { running: true })
    h.setReading('T4W', { completedTurn: 0, failed: false })
    runComplete(h, 'T4W')
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1)
    mode = 'fail'
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.equal(h.ofType('confirm').length, 1, 'failed recheck keeps the card')
    assert.ok(fetchMock.calls.length >= 2, 'first recheck happened, calls=' + fetchMock.calls.length)
    mode = 'ok'
    state = TEAM_RUNNING
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.equal(h.ofType('confirm').length, 0, 'watcher re-armed after the failure and cleared the approved card')
    h.close()
  })

  // T4-7) A stale watcher response (from a recheck armed for an OLD card) must
  //    not clear a NEWER confirmation card announced meanwhile.
  await astep('a stale watcher response cannot clear a newer team confirmation (T4-7)', async () => {
    let state = { teams: [] }
    let mode = 'ok'
    const calls = []
    const held = []
    const fetchMock = function (url) {
      calls.push(url)
      if (mode === 'hang') {
        const stale = state
        return new Promise((resolve) => {
          held.push(() => resolve({ ok: true, status: 200, json: () => Promise.resolve(stale) }))
        })
      }
      return Promise.resolve().then(() => ({
        ok: true, status: 200, json: () => Promise.resolve(state),
      }))
    }
    const h = createHarness({ fetch: fetchMock })
    h.addSession('T4S')
    // 1) no team work -> normal done card
    h.setStatus('T4S', { running: true })
    h.setReading('T4S', { completedTurn: 0, failed: false })
    runComplete(h, 'T4S')
    await microtasks()
    assert.equal(h.ofType('done').length, 1, 'turn 1 done card')
    // 2) staged plan team-1 -> team confirm card + watcher armed (attempt 1)
    state = TEAM_REVIEW
    runComplete(h, 'T4S')
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1, 'team-1 confirmation card')
    assert.equal(h.ofType('done').length, 1)
    // 3) the watcher recheck fires into a hung fetch holding a stale snapshot
    mode = 'hang'
    state = TEAM_DONE
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.ok(calls.length >= 2, 'watcher recheck started, calls=' + calls.length)
    assert.equal(held.length, 1, 'recheck is in flight')
    // 4) meanwhile a NEW staged plan (team-2) is announced (new card + watcher attempt 2)
    mode = 'ok'
    state = TEAM_REVIEW_B
    runComplete(h, 'T4S')
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1, 'newer team-2 confirmation card announced')
    // 5) release the stale attempt-1 response (says team-1 approved)
    const release = held.shift()
    release()
    await microtasks()
    assert.equal(h.ofType('confirm').length, 1, 'stale response cannot clear the newer card')
    // 6) approving the new plan still auto-clears the newer card
    state = TEAM_DONE
    await new Promise((resolve) => setTimeout(resolve, 3300))
    assert.equal(h.ofType('confirm').length, 0, 'new plan approval still auto-clears')
    h.close()
  })

  // >>> V2 TESTS BEGIN

  // ============================================================ v2 helpers
  // React is mocked by the harness: components are plain functions returning
  // element trees. Expanding the overlay tree gives us the real DOM-like nodes
  // (with className/aria/onClick) exactly as a browser would receive them.
  function v2Expanded(node) {
    if (node === null || node === undefined || node === false) return node
    if (Array.isArray(node)) return node.map(v2Expanded)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') return v2Expanded(node.type(node.props || {}))
    const props = node.props || {}
    if (props.children === undefined) return node
    const children = Array.isArray(props.children) ? props.children.map(v2Expanded) : v2Expanded(props.children)
    return Object.assign({}, node, { props: Object.assign({}, props, { children }) })
  }
  function v2Render(h, slotName) {
    const fn = h.slots[slotName]
    assert.equal(typeof fn, 'function', 'slot registered: ' + slotName)
    return v2Expanded(fn())
  }
  function v2Collect(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const n of node) v2Collect(n, pred, out); return out }
    if (pred(node)) out.push(node)
    if (node.props && node.props.children !== undefined) v2Collect(node.props.children, pred, out)
    return out
  }
  function v2First(node, pred) { return v2Collect(node, pred)[0] || null }
  function v2Classes(node) { return String((node && node.props && node.props.className) || '').split(/\s+/).filter(Boolean) }
  function v2HasClass(node, cls) { return v2Classes(node).includes(cls) }
  function v2Text(node) {
    if (node === null || node === undefined || node === false || node === true) return ''
    if (Array.isArray(node)) return node.map(v2Text).join('')
    if (typeof node !== 'object') return String(node)
    return v2Text(node.props ? node.props.children : '')
  }
  function v2Root(h, t) {
    // The overlay mounts <ReminderCard t={toast}/>; expand that component to
    // obtain the card's root DOM node (class dtn-card, aria-*, onClick...).
    const tree = h.slots['shell.overlay']()
    const comp = v2First(tree, (n) => n.props && n.props.t && n.props.t.id === t.id)
    assert.ok(comp, 'card component rendered for ' + t.type)
    const root = v2Expanded(comp)
    assert.ok(v2HasClass(root, 'dtn-card'), 'card root rendered for ' + t.type)
    return root
  }
  function v2OverlayCss(h) {
    return String(v2First(v2Render(h, 'shell.overlay'), (n) => n.type === 'style').props.children)
  }
  function v2Click(node) {
    const ev = { stopped: false, stopPropagation() { this.stopped = true } }
    node.props.onClick(ev)
    return ev
  }
  function v2Switch(h, label) {
    const tree = v2Render(h, 'settings.general.group.notifications.item')
    return v2First(tree, (n) => n.type === 'button' && v2HasClass(n, 'dtn-switch') && n.props['aria-label'] === label) || null
  }

  // ========================================================== v2 auto-collapse
  await astep('v2 collapse: all three reminder types fold into the Scheme A bar exactly 60s after appearing', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('A', { title: '会话甲' })
    h.addSession('B', { title: '会话乙' })
    h.addSession('C', { title: '会话丙' })
    runComplete(h, 'A')
    runComplete(h, 'B', true)
    h.setStatus('C', { pendingInteraction: { kind: 'question', key: 'q-collapse', questions: [{ question: '是否继续？' }] } })
    assert.equal(h.toasts().length, 3, 'three reminders on screen')
    const created = h.now()
    const types = {
      done: { word: '运行结束', action: '查看会话', title: '会话甲' },
      error: { word: '运行异常', action: '查看原因', title: '会话乙' },
      confirm: { word: '需要确认', action: '去确认', title: '会话丙' },
    }
    for (const type of Object.keys(types)) {
      const t = h.ofType(type)[0]
      assert.equal(t.collapsed, false)
      assert.ok(!t.demo)
      const root = v2Root(h, t)
      assert.ok(v2HasClass(root, 'dtn-card-' + type))
      assert.equal(root.props['aria-expanded'], 'true')
      assert.equal(root.props['aria-label'], undefined)
    }
    h.advance(59999)
    for (const type of Object.keys(types)) assert.equal(h.ofType(type)[0].collapsed, false, type + ' still expanded before 60s')
    h.advance(1)
    for (const type of Object.keys(types)) {
      const spec = types[type]
      const t = h.ofType(type)[0]
      assert.equal(t.collapsed, true, type + ' auto-collapsed at 60000ms')
      assert.equal(t.createdAt, created)
      const root = v2Root(h, t)
      assert.ok(v2HasClass(root, 'dtn-collapsed'), type + ' root carries dtn-collapsed')
      assert.equal(root.props['aria-expanded'], 'false')
      assert.ok(String(root.props['aria-label']).indexOf(spec.word) !== -1 && String(root.props['aria-label']).indexOf(spec.title) !== -1, 'collapsed aria-label names state and session')
      // compact face content: brand mark, type badge, status word, session, action
      const mini = v2First(root, (n) => v2HasClass(n, 'dtn-mini'))
      assert.ok(mini, 'mini strip exists')
      const brand = v2First(root, (n) => v2HasClass(n, 'dtn-mini-brand'))
      assert.equal(brand.props.role, 'img')
      assert.equal(brand.props['aria-label'], 'DeepSeek Harness')
      const badge = v2First(root, (n) => v2HasClass(n, 'dtn-mini-badge'))
      assert.ok(v2Collect(badge, (n) => n.type === 'svg').length === 1, 'type icon present')
      assert.equal(v2Text(v2First(root, (n) => v2HasClass(n, 'dtn-mini-word'))), spec.word)
      const title = v2First(root, (n) => v2HasClass(n, 'dtn-mini-title'))
      assert.equal(v2Text(title), spec.title)
      assert.equal(title.props.title, spec.title)
      const act = v2First(root, (n) => v2HasClass(n, 'dtn-mini-act'))
      assert.ok(v2HasClass(act, 'dtn-ma-' + type))
      assert.equal(v2Text(act), spec.action)
      assert.equal(act.props['aria-label'], spec.action)
      assert.equal(typeof act.props.onClick, 'function')
      assert.equal(v2First(root, (n) => v2HasClass(n, 'dtn-mini-expand')).props['aria-label'], '展开完整卡片')
      assert.equal(v2First(root, (n) => v2HasClass(n, 'dtn-mini-close')).props['aria-label'], '关闭提醒')
      // expanded face keeps the manual fold entry (hidden by CSS only)
      assert.ok(v2First(root, (n) => v2HasClass(n, 'dtn-collapse')))
      assert.ok(v2First(root, (n) => v2HasClass(n, 'dtn-brand')))
      // collapsed state must not trigger a removal timer or drop OS notifications
      assert.ok(!t.leaving)
    }
    assert.equal(h.pendingTimers(), 0, 'no timers remain once every card folded')
    assert.equal(h.notifications.length, 3, 'folding never closes system notifications')
    assert.ok(h.notifications.every((n) => n.closed === false))
    // CSS contract: ~360x46 strip, compact face switching, responsive + reduced motion + theme vars
    const css = v2OverlayCss(h)
    assert.ok(/\.dtn-card\{[^}]*width:360px;height:208px;max-width:100%/.test(css), 'expanded card keeps 360px width and max-width guard')
    assert.ok(/\.dtn-card\.dtn-collapsed\{height:46px;padding:0;\}/.test(css), 'collapsed card is 46px tall')
    assert.ok(/\.dtn-mini\{display:none;[^}]*align-items:center;gap:8px;height:100%;width:100%;box-sizing:border-box/.test(css), 'mini bar lays out as one compact row')
    assert.ok(/\.dtn-card\.dtn-collapsed \.dtn-mini\{display:flex;\}/.test(css))
    assert.ok(/\.dtn-card\.dtn-collapsed \.dtn-brand,\s*\.dtn-card\.dtn-collapsed \.dtn-head,\s*\.dtn-card\.dtn-collapsed \.dtn-foot\{display:none;\}/.test(css))
    assert.ok(/\.dtn-mini-title\{flex:1 1 auto;min-width:0;[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis;/.test(css), 'long session names truncate instead of overflowing')
    assert.ok(/\.dtn-mini-word\{[^}]*white-space:nowrap;/.test(css), 'status word never wraps')
    assert.ok(/\.dtn-mini-act\{[^}]*white-space:nowrap;/.test(css), 'action never wraps')
    assert.ok(/@media \(max-width:330px\)\{[\s\S]*?\.dtn-mini-expand\{display:none;\}/.test(css), 'narrow viewport drops the secondary expand button')
    assert.ok(/@media \(prefers-reduced-motion: reduce\)\{[\s\S]*?\.dtn-card\{animation:none !important;transition:none !important;\}/.test(css))
    assert.ok(/\.dtn-action,\.dtn-arrow,\.dtn-read,\.dtn-close,\.dtn-collapse,\.dtn-mini-btn,\.dtn-mini-act\{transition:none;\}/.test(css))
    assert.ok(css.indexOf('--dsw-alias-label-primary') !== -1 && css.indexOf('--dsw-alias-brand-primary') !== -1, 'light/dark theme variables are reused')
    h.close()
  })

  await astep('v2 collapse: mini action/expand/close stop propagation and match the full-card actions', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('M1', { title: '会话M1' })
    h.addSession('M2', { title: '会话M2' })
    h.addSession('M3', { title: '会话M3' })
    runComplete(h, 'M1')
    runComplete(h, 'M2', true)
    h.setStatus('M3', { pendingInteraction: { kind: 'approval', key: 'ap1', toolName: 'shell', displayReason: '运行命令' } })
    h.advance(60000)
    // done -> primary action removes the reminder and opens that session
    let act = v2First(v2Root(h, h.ofType('done')[0]), (n) => v2HasClass(n, 'dtn-mini-act'))
    let ev = v2Click(act)
    assert.equal(ev.stopped, true, 'mini action stops propagation')
    assert.equal(h.ofType('done').length, 0)
    assert.deepEqual(h.opened, ['M1'])
    // error -> same primary action contract
    act = v2First(v2Root(h, h.ofType('error')[0]), (n) => v2HasClass(n, 'dtn-mini-act'))
    ev = v2Click(act)
    assert.equal(ev.stopped, true)
    assert.equal(h.ofType('error').length, 0)
    assert.deepEqual(h.opened, ['M1', 'M2'])
    // confirm -> opens the session only; never resolves/marks the interaction
    const before = h.statusSnapshot().get('M3')
    const readingBefore = JSON.parse(JSON.stringify(h.reading.items))
    const statusBefore = Array.from(h.statusSnapshot().entries()).map((e) => [e[0], Object.assign({}, e[1])])
    act = v2First(v2Root(h, h.ofType('confirm')[0]), (n) => v2HasClass(n, 'dtn-mini-act'))
    ev = v2Click(act)
    assert.equal(ev.stopped, true)
    assert.equal(h.ofType('confirm').length, 0)
    assert.deepEqual(h.opened, ['M1', 'M2', 'M3'])
    assert.equal(h.statusSnapshot().get('M3').pendingInteraction.key, 'ap1', 'action never resolves the pending interaction')
    assert.equal(before.pendingInteraction.key, 'ap1')
    assert.deepEqual(h.reading.items, readingBefore, 'actions never mark DSH sessions read')
    assert.deepEqual(Array.from(h.statusSnapshot().entries()).map((e) => [e[0], Object.assign({}, e[1])]), statusBefore, 'actions never change DSH session status')
    assert.equal(h.pendingTimers(), 0)
    h.close()
  })

  await astep('v2 collapse: manual fold stays folded; expand resets the 60s timer; close clears timers', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('D', { title: '会话丁' })
    runComplete(h, 'D')
    h.advance(60000)
    let t = h.ofType('done')[0]
    assert.equal(t.collapsed, true, 'auto-folded first')
    // expand through the mini expand button: stops propagation and is expanded again
    let expandBtn = v2First(v2Root(h, t), (n) => v2HasClass(n, 'dtn-mini-expand'))
    let ev = v2Click(expandBtn)
    assert.equal(ev.stopped, true)
    assert.equal(h.ofType('done')[0].collapsed, false, 'expand button restores the full card')
    // timer restarted from the expansion instant: exactly 60s from now
    h.advance(59999)
    assert.equal(h.ofType('done')[0].collapsed, false, 'not folded early after expanding')
    h.advance(1)
    assert.equal(h.ofType('done')[0].collapsed, true, 'folds 60s after the manual expand')
    // clicking the collapsed bar expands it too (timer restarts again)
    t = h.ofType('done')[0]
    const root = v2Root(h, t)
    ev = v2Click(root)
    assert.equal(h.ofType('done')[0].collapsed, false, 'clicking the collapsed bar expands it')
    assert.equal(h.ofType('done').length, 1, 'clicking a collapsed bar must not run the primary action')
    assert.deepEqual(h.opened, [])
    // manual fold from the full card: button stops propagation, card folds and stays folded
    const fullRoot = v2Root(h, h.ofType('done')[0])
    const foldBtn = v2First(fullRoot, (n) => v2HasClass(n, 'dtn-collapse'))
    assert.equal(foldBtn.props['aria-label'], '手动折叠（保持折叠，不再自动展开）')
    ev = v2Click(foldBtn)
    assert.equal(ev.stopped, true)
    assert.equal(h.ofType('done')[0].collapsed, true, 'manual fold collapses immediately')
    assert.equal(h.ofType('done').length, 1, 'manual fold is not a primary action')
    assert.deepEqual(h.opened, [])
    h.advance(600000)
    assert.equal(h.ofType('done').length, 1, 'manually folded card never auto-expands or disappears')
    assert.equal(h.ofType('done')[0].collapsed, true, 'manually folded card stays folded')
    // keyboard: Enter on the collapsed card expands; Enter on the full card runs the primary action
    let kt = h.ofType('done')[0]
    const kroot = v2Root(h, kt)
    let prevented = false
    kroot.props.onKeyDown({ key: 'Enter', target: kroot, currentTarget: kroot, preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(h.ofType('done')[0].collapsed, false, 'Enter on collapsed bar expands')
    // inner controls own their keys: a bubbling Enter from a button is ignored
    const foldBtn2 = v2First(v2Root(h, h.ofType('done')[0]), (n) => v2HasClass(n, 'dtn-collapse'))
    h.ofType('done')[0]
    const innerEv = { key: 'Enter', target: foldBtn2, currentTarget: kroot, preventDefault() { throw new Error('inner key must not be handled') } }
    kroot.props.onKeyDown(innerEv)
    assert.equal(h.ofType('done').length, 1, 'inner key events do not trigger the card')
    assert.deepEqual(h.opened, [])
    // close from the collapsed strip: stops propagation, removes card and its timer
    h.advance(60000)
    t = h.ofType('done')[0]
    assert.equal(t.collapsed, true)
    const closeBtn = v2First(v2Root(h, t), (n) => v2HasClass(n, 'dtn-mini-close'))
    ev = v2Click(closeBtn)
    assert.equal(ev.stopped, true)
    assert.equal(h.toasts().length, 0, 'mini close removes the reminder')
    assert.deepEqual(h.opened, [], 'close is not a primary action')
    assert.equal(h.pendingTimers(), 0, 'closing the card clears its collapse timer')
    h.advance(120000)
    assert.equal(h.toasts().length, 0)
    h.close()
  })

  await astep('v2 collapse: settings switch (default on) disables auto-fold, restores expanded cards and persists', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('S', { title: '会话戊' })
    runComplete(h, 'S')
    const label = '60 秒后自动折叠提醒卡'
    let sw = v2Switch(h, label)
    assert.ok(sw, 'auto-collapse switch is rendered in the settings slot')
    assert.equal(sw.props['aria-checked'], 'true', 'defaults to on')
    assert.ok(v2HasClass(sw, 'dtn-switch-on'))
    h.advance(30000)
    // turn the switch off before the 60s mark: the pending countdown is cancelled
    v2Click(sw)
    sw = v2Switch(h, label)
    assert.equal(sw.props['aria-checked'], 'false')
    assert.ok(!v2HasClass(sw, 'dtn-switch-on'))
    assert.equal(JSON.parse(h.localStorage.store['dsh-notify-cards.prefs.v1']).autoCollapse, false, 'preference persisted')
    assert.equal(h.ofType('done')[0].collapsed, false, 'already-expanded card stays expanded')
    assert.equal(h.pendingTimers(), 0, 'disabling cancels outstanding collapse timers')
    h.advance(180000)
    assert.equal(h.ofType('done')[0].collapsed, false, 'never auto-folds while disabled')
    assert.equal(h.toasts().length, 1)
    // a card that appears while disabled also stays expanded
    h.addSession('S2', { title: '会话己' })
    runComplete(h, 'S2', true)
    h.advance(120000)
    assert.equal(h.ofType('error')[0].collapsed, false, 'new cards do not fold while disabled')
    // manual fold still works while the switch is off, and no timer is armed
    let foldBtn = v2First(v2Root(h, h.ofType('error')[0]), (n) => v2HasClass(n, 'dtn-collapse'))
    v2Click(foldBtn)
    assert.equal(h.ofType('error')[0].collapsed, true, 'manual fold is available even when auto-fold is disabled')
    assert.equal(h.pendingTimers(), 0, 'manual fold arms no timer while auto-fold is off')
    // expanding while disabled stays expanded
    v2Click(v2First(v2Root(h, h.ofType('error')[0]), (n) => v2HasClass(n, 'dtn-mini-expand')))
    assert.equal(h.ofType('error')[0].collapsed, false)
    h.advance(120000)
    assert.equal(h.ofType('error')[0].collapsed, false, 'expand does not arm a timer while auto-fold is off')
    // turn it back on: currently expanded cards get a fresh 60s countdown
    sw = v2Switch(h, label)
    v2Click(sw)
    sw = v2Switch(h, label)
    assert.equal(sw.props['aria-checked'], 'true')
    assert.equal(JSON.parse(h.localStorage.store['dsh-notify-cards.prefs.v1']).autoCollapse, true)
    h.advance(59999)
    assert.equal(h.ofType('done')[0].collapsed, false, 're-enabling restarts the countdown, not an immediate fold')
    assert.equal(h.ofType('error')[0].collapsed, false)
    h.advance(1)
    assert.equal(h.ofType('done')[0].collapsed, true, 'cards fold 60s after auto-fold is re-enabled')
    assert.equal(h.ofType('error')[0].collapsed, true)
    assert.equal(h.pendingTimers(), 0)
    h.close()
    // a stored "off" preference survives a fresh engine start
    const h2 = createHarness({
      fakeTimers: true,
      storage: { 'dsh-notify-cards.prefs.v1': JSON.stringify({ enabled: true, system: true, sound: true, autoCollapse: false }) },
    })
    const sw2 = v2Switch(h2, label)
    assert.equal(sw2.props['aria-checked'], 'false', 'stored disabled preference is restored')
    h2.addSession('Z', { title: '会话庚' })
    runComplete(h2, 'Z')
    h2.advance(120000)
    assert.equal(h2.ofType('done')[0].collapsed, false)
    h2.close()
  })

  await astep('v2 collapse: turning auto-fold off restores auto-collapsed cards but keeps manual folds', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('S3', { title: '会话辛' })
    h.addSession('S4', { title: '会话壬' })
    runComplete(h, 'S3')
    runComplete(h, 'S4')
    h.advance(60000)
    assert.equal(h.ofType('done').every((t) => t.collapsed === true), true, 'both cards auto-folded')
    // Fold S3 by hand before disabling: that explicit choice must survive.
    const s3 = h.ofType('done').find((t) => t.sessionId === 'S3')
    v2Click(v2First(v2Root(h, s3), (n) => v2HasClass(n, 'dtn-mini-expand')))
    assert.equal(h.toasts().find((t) => t.sessionId === 'S3').collapsed, false, 'S3 expanded again')
    assert.equal(h.toasts().find((t) => t.sessionId === 'S4').collapsed, true, 'S4 still auto-folded')
    const label = '60 秒后自动折叠提醒卡'
    v2Click(v2Switch(h, label)) // off
    const after = h.toasts()
    assert.equal(after.find((t) => t.sessionId === 'S4').collapsed, false, 'auto-folded S4 is restored to the full card when the switch is turned off')
    assert.equal(after.find((t) => t.sessionId === 'S3').collapsed, false)
    assert.equal(h.pendingTimers(), 0)
    h.advance(180000)
    assert.equal(h.toasts().every((t) => t.collapsed === false), true, 'nothing folds while disabled')
    // Manual fold while disabled: stays folded even when auto-fold is re-enabled.
    const s3b = h.toasts().find((t) => t.sessionId === 'S3')
    v2Click(v2First(v2Root(h, s3b), (n) => v2HasClass(n, 'dtn-collapse')))
    assert.equal(h.toasts().find((t) => t.sessionId === 'S3').collapsed, true)
    v2Click(v2Switch(h, label)) // on
    h.advance(60000)
    assert.equal(h.toasts().find((t) => t.sessionId === 'S4').collapsed, true, 'expanded S4 folds 60s after re-enabling')
    assert.equal(h.toasts().find((t) => t.sessionId === 'S3').collapsed, true, 'manually folded S3 never auto-expands')
    h.advance(600000)
    assert.equal(h.toasts().find((t) => t.sessionId === 'S3').collapsed, true, 'manual fold is kept')
    h.close()
  })

  await astep('v2 collapse: closing a card, removing its session or disposing the engine leaves no timers behind', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('X', { title: '会话X' })
    runComplete(h, 'X')
    h.advance(1000)
    assert.equal(h.pendingTimers(), 1, 'one collapse timer armed')
    // close via the expanded card's close button
    let closeBtn = v2First(v2Root(h, h.ofType('done')[0]), (n) => v2HasClass(n, 'dtn-close'))
    let ev = v2Click(closeBtn)
    assert.equal(ev.stopped, true)
    assert.equal(h.toasts().length, 0, 'close button removes the card')
    assert.equal(h.pendingTimers(), 0, 'close button clears the collapse timer')
    h.advance(120000)
    assert.equal(h.toasts().length, 0)
    // "read" closes the local reminder only, and also clears its timer
    runComplete(h, 'X')
    h.advance(500)
    const readBtn = v2First(v2Root(h, h.ofType('done')[0]), (n) => v2HasClass(n, 'dtn-read'))
    v2Click(readBtn)
    assert.equal(h.toasts().length, 0)
    assert.equal(h.pendingTimers(), 0, 'read button clears the timer')
    assert.deepEqual(h.opened, [], 'read never opens or marks the session')
    // collapsing via timer leaves zero timers; a new reminder then gets its own
    runComplete(h, 'X')
    h.advance(60000)
    assert.equal(h.ofType('done')[0].collapsed, true)
    assert.equal(h.pendingTimers(), 0)
    // dismiss the folded card through the mini close button before the next turn
    v2Click(v2First(v2Root(h, h.ofType('done')[0]), (n) => v2HasClass(n, 'dtn-mini-close')))
    assert.equal(h.toasts().length, 0, 'mini close removes a folded reminder')
    // session removed from the list -> its cards, timers and system handles are dropped
    runComplete(h, 'X')
    h.advance(1000)
    assert.equal(h.toasts().length, 1)
    const liveNotif = h.notifications[h.notifications.length - 1]
    assert.equal(liveNotif.closed, false)
    assert.equal(h.pendingTimers(), 1)
    h.removeSession('X')
    assert.equal(h.toasts().length, 0, 'removing the session drops its local reminder')
    assert.equal(liveNotif.closed, true, 'removing the session closes the matching system notification')
    assert.equal(h.pendingTimers(), 0, 'removing the session leaves no collapse timer')
    h.advance(120000)
    assert.equal(h.toasts().length, 0)
    // preview cards can be re-opened: the old card's timer is replaced, never duplicated
    h.setStatus('X', { pendingInteraction: undefined })
    h.addSession('X', { title: '会话X' })
    const chip = v2First(v2Render(h, 'settings.general.group.notifications.item'), (n) => v2HasClass(n, 'dtn-chip') && v2HasClass(n, 'dtn-chip-confirm'))
    assert.ok(chip, 'preview chip exists')
    chip.props.onClick()
    h.advance(30000)
    chip.props.onClick()
    h.advance(30000)
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].collapsed, false, 're-preview resets the countdown of the single demo card')
    h.advance(30000)
    assert.equal(h.ofType('confirm')[0].collapsed, true, 'the demo card folds 60s after the latest preview')
    assert.equal(h.pendingTimers(), 0)
    // engine dispose clears everything that is still armed
    h.addSession('Y', { title: '会话Y' })
    runComplete(h, 'Y')
    h.advance(1000)
    assert.equal(h.pendingTimers(), 1)
    h.close()
    assert.equal(h.pendingTimers(), 0, 'dispose clears the armed collapse timer')
    h.advance(120000)
    assert.equal(h.toasts().length, 0)
    assert.equal(h.listenerCounts().win.listenerCount('blur'), 0)
    assert.equal(h.listenerCounts().win.listenerCount('focus'), 0)
    assert.equal(h.listenerCounts().doc.listenerCount('visibilitychange'), 0)
    assert.equal(h.listenerCounts().doc.listenerCount('pointerdown'), 0)
    assert.equal(h.listenerCounts().doc.listenerCount('keydown'), 0)
  })

  // ============================================ v2 auto-dismiss on return to DSH
  // Small shared helpers for the adapter/polling tests (also used by part 03).
  function v2Res(body, headers) {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    const hmap = headers || {}
    return {
      ok: true,
      status: 200,
      headers: {
        get(name) {
          const k = String(name).toLowerCase()
          if (Object.prototype.hasOwnProperty.call(hmap, k)) return hmap[k]
          if (Object.prototype.hasOwnProperty.call(hmap, name)) return hmap[name]
          return null
        },
      },
      text: () => Promise.resolve(text),
    }
  }
  function v2Fetch(handler) {
    const calls = []
    const fn = function (url, init) {
      calls.push({ url: url, init: init || {} })
      return Promise.resolve()
        .then(function () { return handler(url, init || {}, calls.length) })
        .then(function (out) {
          if (out && out.__throw) throw new Error('network down')
          return out
        })
    }
    fn.calls = calls
    return fn
  }
  function v2Register(h, descriptor) {
    assert.equal(typeof h.window.dshTaskNotify, 'object', 'public extension namespace exposed')
    assert.equal(typeof h.window.dshTaskNotify.registerWaitingAdapter, 'function', 'registerWaitingAdapter exposed')
    return h.window.dshTaskNotify.registerWaitingAdapter(descriptor)
  }
  function v2Chip(h, type) {
    const tree = v2Render(h, 'settings.general.group.notifications.item')
    const chip = v2First(tree, (n) => n.type === 'button' && v2HasClass(n, 'dtn-chip-' + type))
    assert.ok(chip, 'preview chip for ' + type)
    v2Click(chip)
  }

  await astep('v2.2 return: focus without leaving keeps every card; blur→focus folds all three types into compact bars, closes OS toasts and never changes DSH state', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('A', { title: '会话甲' })
    h.addSession('B', { title: '会话乙' })
    h.addSession('C', { title: '会话丙' })
    runComplete(h, 'A')
    runComplete(h, 'B', true)
    h.setStatus('C', { pendingInteraction: { kind: 'question', key: 'q-return', questions: [{ question: '是否继续？' }] } })
    assert.equal(h.toasts().length, 3)
    assert.equal(h.notifications.length, 3, 'three system toasts were raised')
    assert.ok(h.notifications.every((n) => n.closed === false))
    const readBefore = JSON.stringify(h.reading.items)
    const statusBefore = JSON.stringify(Array.from(h.statusSnapshot().entries()))
    // Already in front of DSH: focus / visibility events without ever leaving do nothing.
    h.focusWindow()
    h.showPage()
    h.advance(500)
    assert.equal(h.toasts().length, 3, 'never left → cards stay expanded')
    assert.ok(h.toasts().every((t) => !t.leaving && !t.collapsed))
    assert.ok(h.notifications.every((n) => n.closed === false))
    // Leaving marks the absence but does not dismiss anything by itself.
    h.blurWindow()
    h.advance(5000)
    assert.equal(h.toasts().length, 3, 'blur alone never dismisses')
    assert.ok(h.toasts().every((t) => !t.leaving))
    assert.ok(h.notifications.every((n) => n.closed === false))
    // Coming back folds every local card to its compact bar. Opening DSH is a
    // return, not a click into a conversation: nothing may be removed here.
    h.focusWindow()
    assert.equal(h.toasts().length, 3, 'cards remain mounted after return')
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.foldManual === false && t.leaving === false))
    for (const t of h.toasts()) {
      const root = v2Root(h, t)
      assert.ok(v2HasClass(root, 'dtn-collapsed'), 'collapsed class on ' + t.type)
      assert.ok(!v2HasClass(root, 'dtn-leaving'), 'never fading out on return')
    }
    const css = v2OverlayCss(h)
    assert.ok(h.notifications.every((n) => n.closed === true), 'all matching system toasts closed best-effort')
    assert.equal(h.pendingTimers(), 0, 'fold clears all collapse/removal timers')
    h.advance(189)
    assert.equal(h.toasts().length, 3, 'cards stay after 189ms')
    h.advance(1)
    h.advance(60000)
    assert.equal(h.toasts().length, 3, 'all reminders remain as compact bars after 60s')
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    assert.equal(h.pendingTimers(), 0)
    assert.equal(JSON.stringify(h.reading.items), readBefore, 'read records untouched')
    assert.equal(JSON.stringify(Array.from(h.statusSnapshot().entries())), statusBefore, 'session status and pendingInteraction untouched')
    assert.deepEqual(h.opened, [], 'nothing opened, approved or answered')
    // Returning again with every card already folded is a harmless no-op.
    h.blurWindow()
    h.focusWindow()
    h.advance(500)
    assert.equal(h.toasts().length, 3)
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    assert.ok(h.notifications.every((n) => n.closed === true))
    assert.equal(h.pendingTimers(), 0)
    h.close()
  })

  await astep('v2.2 return: cards raised while DSH was in the background (blur+hidden) are folded, never dismissed, even when DSH restores the reminded conversation', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('A', { title: '会话甲' })
    h.addSession('B', { title: '会话乙' })
    runComplete(h, 'A')
    h.blurWindow()
    h.hidePage()
    assert.equal(h.toasts().length, 1, 'existing card survives while away')
    // A new reminder appears while the user is away.
    runComplete(h, 'B', true)
    assert.equal(h.toasts().length, 2)
    // A focus event while the document is still hidden is not "back at DSH".
    h.focusWindow()
    h.advance(500)
    assert.equal(h.toasts().length, 2, 'still hidden → not dismissed early')
    assert.ok(h.toasts().every((t) => !t.leaving && !t.collapsed))
    // DSH may restore showing B (the very conversation whose error card was
    // raised while away). Opening DSH must still only fold, not dismiss B.
    h.showSession('B')
    // Page becomes visible again → both the old and the newly raised card fold.
    h.showPage()
    assert.equal(h.toasts().length, 2)
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    assert.equal(h.notifications.length, 2)
    assert.ok(h.notifications.every((n) => n.closed === true))
    assert.equal(h.pendingTimers(), 0)
    h.advance(190)
    assert.equal(h.toasts().length, 2, 'nothing removed on return')
    h.advance(60000)
    assert.equal(h.toasts().length, 2, 'nothing removed after 60s either')
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    assert.equal(h.pendingTimers(), 0)
    h.close()
  })

  await astep('v2.2 return: visibilitychange hidden→visible alone folds preview and real cards synchronously even with reduced motion; nothing is removed', async () => {
    const h = createHarness({ fakeTimers: true, reducedMotion: true })
    h.addSession('A', { title: '会话甲' })
    runComplete(h, 'A')
    v2Chip(h, 'error')
    assert.equal(h.toasts().length, 2, 'real card plus preview card')
    assert.ok(h.notifications.length >= 2)
    h.hidePage()
    assert.equal(h.toasts().length, 2, 'hiding alone never folds or dismisses')
    h.showPage()
    assert.equal(h.toasts().length, 2, 'return folds; cards remain')
    assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    assert.equal(h.pendingTimers(), 0, 'no timer left after folding')
    assert.ok(h.notifications.every((n) => n.closed === true))
    assert.deepEqual(h.opened, [])
    assert.match(v2OverlayCss(h), /@media \(prefers-reduced-motion: reduce\)\{\s*\.dtn-card\{animation:none !important;transition:none !important;\}/, 'reduced-motion CSS disables transitions')
    h.advance(60000)
    assert.equal(h.toasts().length, 2, 'still two compact bars after 60s')
    h.close()
  })

  await astep('v2.2/v2.3 return: pointerdown/keydown outside the reminder layer folds cards; clicks/keys inside do not; switching conversations never removes a reminder; DSH state stays untouched', async () => {
    const h = createHarness({ fakeTimers: true })
    try {
      h.addSession('A', { title: '会话甲' })
      h.addSession('B', { title: '会话乙' })
      h.showSession('A')
      runComplete(h, 'A')
      h.setStatus('B', { pendingInteraction: { kind: 'question', key: 'q-activity', questions: [{ question: '继续？' }] } })
      v2Chip(h, 'error')
      assert.equal(h.toasts().length, 3, 'real done + real confirm + preview error')
      const readBefore = JSON.stringify(h.reading.items)
      const statusBefore = JSON.stringify(Array.from(h.statusSnapshot().entries()))
      const doc = h.listenerCounts().doc
      const inside = { closest: (sel) => sel === '.dtn-layer' ? {} : null }
      const outside = { closest: () => null }
      // Interaction with the reminder layer itself belongs to the card action.
      doc.dispatch('pointerdown', { type: 'pointerdown', target: inside })
      doc.dispatch('keydown', { type: 'keydown', target: inside })
      h.advance(500)
      assert.equal(h.toasts().length, 3, 'inside-layer interaction never folds or dismisses cards')
      assert.ok(h.toasts().every((t) => !t.leaving && !t.collapsed))
      // User is already in DSH and clicks the composer or types: this is using
      // DSH, not reading a reminder, so every card folds into its compact bar.
      doc.dispatch('pointerdown', { type: 'pointerdown', target: outside })
      assert.equal(h.toasts().length, 3, 'cards remain mounted as compact bars')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      assert.ok(h.notifications.every((n) => n.closed === true), 'all matching OS toasts closed')
      assert.equal(h.pendingTimers(), 0, 'folding clears collapse/removal timers')
      h.advance(189)
      assert.equal(h.toasts().length, 3, 'cards stay after 189ms')
      h.advance(1)
      h.advance(60000)
      assert.equal(h.toasts().length, 3, 'cards stay as compact bars after 60s')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      assert.equal(h.pendingTimers(), 0)
      assert.equal(JSON.stringify(h.reading.items), readBefore, 'read records untouched')
      assert.equal(JSON.stringify(Array.from(h.statusSnapshot().entries())), statusBefore, 'session status and pendingInteraction untouched')
      assert.deepEqual(h.opened, [], 'nothing opened, approved or answered')
      // Status republished while the same interaction is still unanswered must
      // not duplicate, expand or remove the folded pending card.
      h.setStatus('B', { running: false })
      h.advance(5000)
      assert.equal(h.toasts().length, 3)
      assert.equal(h.ofType('confirm').length, 1)
      assert.equal(h.ofType('confirm')[0].collapsed, true)
      // v0.2.3: switching conversations never removes any reminder, even the
      // conversation being entered. Cards stay folded and DSH state untouched.
      h.showSession('B')
      assert.equal(h.ofType('confirm').length, 1, 'card for B stays after entering B')
      assert.equal(h.toasts().length, 3, 'every card stays after switching to B')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      h.advance(5000)
      assert.equal(h.toasts().length, 3, 'switching does not remove or duplicate any card')
      // Entering the ended conversation keeps its done card too.
      h.showSession('A')
      assert.equal(h.ofType('done').length, 1, 'done card for A stays after entering A')
      assert.equal(h.toasts().length, 3, 'all three cards still mounted')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      // A preview created after the user activity is still interactive; using
      // DSH again folds it rather than disposing of it.
      v2Chip(h, 'done')
      assert.equal(h.toasts().length, 4)
      const demoDone = h.toasts().find((t) => t.demo && t.type === 'done')
      assert.ok(demoDone)
      assert.equal(demoDone.collapsed, false)
      doc.dispatch('keydown', { type: 'keydown', target: inside })
      assert.equal(demoDone.collapsed, false, 'keys inside the layer stay with the card')
      doc.dispatch('keydown', { type: 'keydown', target: { tagName: 'TEXTAREA', closest: () => null } })
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      h.advance(190)
      h.advance(60000)
      assert.equal(h.toasts().length, 4, 'typing folds, never removes')
      assert.ok(h.notifications.every((n) => n.closed === true))
    } finally { h.close() }
  })

  await astep('v2.2 return: typing in DSH with reduced motion folds cards synchronously without timers', async () => {
    const h = createHarness({ fakeTimers: true, reducedMotion: true })
    try {
      h.addSession('A', { title: '会话甲' })
      runComplete(h, 'A')
      v2Chip(h, 'confirm')
      assert.equal(h.toasts().length, 2)
      h.listenerCounts().doc.dispatch('keydown', { type: 'keydown', target: { closest: () => null } })
      assert.equal(h.toasts().length, 2, 'reduced motion folds cards; cards remain')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      assert.equal(h.pendingTimers(), 0, 'no timer left after folding')
      assert.ok(h.notifications.every((n) => n.closed === true))
      h.advance(60000)
      assert.equal(h.toasts().length, 2, 'still compact after 60s')
    } finally { h.close() }
  })

  await astep('v2.2/v2.3 return: a folded core pending stays compact and is not re-announced; switching conversations never removes it; a new key notifies again; manual preview still works', async () => {
    const h = createHarness({ fakeTimers: true })
    h.addSession('A', { title: '会话甲' })
    h.addSession('B', { title: '会话乙' })
    h.showSession('A')
    const q1 = { kind: 'question', key: 'q-return-1', questions: [{ question: '继续吗？' }] }
    h.setStatus('A', { pendingInteraction: q1 })
    assert.equal(h.toasts().length, 1)
    assert.equal(h.ofType('confirm')[0].source, null)
    assert.equal(h.ofType('confirm')[0].requestKey, 'q-return-1')
    h.blurWindow()
    h.focusWindow()
    h.advance(190)
    assert.equal(h.toasts().length, 1, 'card remains as a compact bar')
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    assert.equal(h.ofType('confirm')[0].leaving, false)
    assert.equal(h.ofType('confirm')[0].requestKey, 'q-return-1')
    // Status republished while the same interaction is still unanswered: no
    // duplicate, no expansion, no removal.
    h.setStatus('A', { running: false })
    h.setStatus('A', { pendingInteraction: Object.assign({}, q1) })
    h.advance(5000)
    assert.equal(h.toasts().length, 1, 'same pending key is not re-announced')
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    assert.equal(h.ofType('confirm')[0].requestKey, 'q-return-1')
    h.setStatus('A', { running: true })
    h.setStatus('A', { running: false })
    assert.equal(h.toasts().length, 1, 'running toggles neither duplicate nor remove the compact pending')
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    // Manual preview remains available; closing the preview leaves the real card.
    v2Chip(h, 'confirm')
    assert.equal(h.toasts().length, 2)
    const demoConfirm = h.ofType('confirm').find((t) => t.demo === true)
    assert.ok(demoConfirm)
    v2Click(v2First(v2Root(h, demoConfirm), (n) => v2HasClass(n, 'dtn-close')))
    assert.equal(h.toasts().length, 1, 'preview can be closed normally')
    assert.equal(h.ofType('confirm')[0].requestKey, 'q-return-1')
    // Switching away to B does not touch A's folded pending.
    h.showSession('B')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].sessionId, 'A')
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    // v0.2.3: switching back into A never removes its reminder; the pending
    // interaction in DSH is untouched, still waiting for the user.
    const readingBefore = JSON.stringify(h.reading.items)
    h.showSession('A')
    assert.equal(h.toasts().length, 1, 'entering the pending conversation keeps its card')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    assert.equal(h.ofType('confirm')[0].leaving, false)
    assert.equal(h.statusSnapshot().get('A').pendingInteraction.key, 'q-return-1', 'DSH pendingInteraction untouched')
    assert.equal(JSON.stringify(h.reading.items), readingBefore, 'DSH read state untouched')
    h.advance(5000)
    assert.equal(h.toasts().length, 1, 'same pending key is not duplicated or removed by a republish')
    // A brand-new pending key is a new signal and notifies.
    h.setStatus('A', { pendingInteraction: { kind: 'approval', key: 'q-return-2', toolName: 'bash', reason: '执行命令' } })
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].requestKey, 'q-return-2')
    assert.match(h.ofType('confirm')[0].heading, /需要你授权/)
    // Interaction cleared, then the same key appears again → a fresh interaction notifies.
    h.setStatus('A', { pendingInteraction: undefined })
    assert.equal(h.toasts().length, 0)
    h.setStatus('A', { pendingInteraction: { kind: 'approval', key: 'q-return-2', toolName: 'bash' } })
    assert.equal(h.ofType('confirm').length, 1, 'cleared and re-raised counts as a new signal')
    h.close()
  })

  await astep('v2 core: unknown pending kinds get generic copy and are never duplicated by an adapter while pending', async () => {
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/ext-board/state') === 0) return v2Res({ session: { waiting: true, ticket: 'ext-1' } })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const unregister = v2Register(h, {
      id: 'ext-board',
      endpoint: '/plugins/ext-board/state',
      query: { session: '{sessionId}' },
      classify(body, ctx) {
        if (!body || typeof body !== 'object' || !body.session) return { state: 'unknown' }
        return body.session.waiting
          ? { state: 'needs-user', requestKey: body.session.ticket, title: '外部看板待确认', detail: '有工单等待处理', osLabel: '外部看板' }
          : { state: 'idle' }
      },
    })
    assert.equal(typeof unregister, 'function', 'registration returns an unregister function')
    h.addSession('A', { title: '会话甲' })
    h.setStatus('A', { pendingInteraction: { kind: 'something-new', key: 'core-future-1' } })
    assert.equal(h.toasts().length, 1)
    const card = h.ofType('confirm')[0]
    assert.equal(card.source, null, 'core card, not an adapter card')
    assert.equal(card.eyebrow, '需要你确认')
    assert.equal(card.heading, '需要你确认', 'unknown kind falls back to generic heading')
    assert.equal(card.detail, '有新的请求正在等你处理', 'unknown kind falls back to generic detail')
    assert.equal(card.actionLabel, '去确认')
    assert.equal(card.requestKey, 'core-future-1')
    // Core pending has priority: no adapter is polled and no adapter card is stacked.
    h.advance(30000)
    await microtasks(20)
    assert.equal(fetchMock.calls.length, 0, 'no adapter GET while a core pending exists')
    assert.equal(h.ofType('confirm').length, 1, 'no adapter confirm duplicates the core card')
    assert.equal(h.toasts().length, 1)
    h.close()
  })


  // ================================== v2 generic waiting adapters (declarative)
  await astep('v2 adapter: registerWaitingAdapter rejects invalid ids, external/unsafe endpoints and write-style descriptors', async () => {
    const fetchMock = v2Fetch(() => v2Res({ teams: [] }))
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const api = h.window.dshTaskNotify
    assert.equal(api.version, '0.2.3')
    const base = { endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) }
    const reg = (over) => api.registerWaitingAdapter(Object.assign({}, base, over))
    assert.throws(() => api.registerWaitingAdapter(), /descriptor must be an object/)
    assert.throws(() => reg({ id: 'x' }), /id must match/, 'too short id')
    assert.throws(() => reg({ id: 'Bad_ID' }), /id must match/, 'uppercase/underscore id')
    assert.throws(() => reg({ id: '1ok' }), /id must match/, 'must start with a letter')
    assert.throws(() => reg({ id: 'ok-id', endpoint: 'https://evil.example/state' }), /same-origin relative path/, 'absolute https URL')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '//evil.example/state' }), /same-origin relative path/, 'protocol-relative URL')
    assert.throws(() => reg({ id: 'ok-id', endpoint: 'http:/state' }), /same-origin relative path/, 'scheme without slashes')
    assert.throws(() => reg({ id: 'ok-id', endpoint: 'plugins/x/state' }), /same-origin relative path/, 'missing leading slash')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '' }), /non-empty relative path/, 'empty endpoint')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/../secret' }), /traverse directories/, 'dot-dot traversal')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/./secret' }), /traverse directories/, 'dot segment')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state?y=1' }), /must not contain a query, fragment/, 'embedded query')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state#frag' }), /must not contain a query, fragment/, 'embedded fragment')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/%2e%2e/secret' }), /percent-encoding/, 'percent encoding')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins\\x\\state' }), /backslash/, 'backslash')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', method: 'POST' }), /only use GET/, 'POST rejected')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', method: 'DELETE' }), /only use GET/, 'DELETE rejected')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', method: 1 }), /only use GET/, 'non-string method rejected')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', body: '{}' }), /read-only/, 'body rejected')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', headers: { 'X-A': '1' } }), /read-only/, 'custom headers rejected')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', classify: 'nope' }), /classify/, 'classify must be function')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', select: 'nope' }), /select must be a function/, 'select must be function')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', query: { 'bad key': '1' } }), /query parameter name is invalid/, 'bad query key')
    assert.throws(() => reg({ id: 'ok-id', endpoint: '/plugins/x/state', query: { session: { nested: 1 } } }), /query values must be strings, numbers or booleans/, 'object query value')
    assert.throws(() => reg({ id: 'agent-teams', endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) }), /id is reserved/, 'built-in id reserved')
    assert.throws(() => reg({ id: 'core', endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) }), /id is reserved/, 'core reserved')
    assert.throws(() => reg({ id: 'team', endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) }), /id is reserved/, 'team reserved')
    // Valid same-origin GET (explicit method allowed); disposer is idempotent.
    const off = api.registerWaitingAdapter({ id: 'ok-id', endpoint: '/plugins/x/state', method: 'get', classify: () => ({ state: 'idle' }) })
    assert.equal(typeof off, 'function')
    assert.throws(() => api.registerWaitingAdapter({ id: 'ok-id', endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) }), /already registered/, 'duplicate id rejected')
    off()
    off()
    const again = api.registerWaitingAdapter({ id: 'ok-id', endpoint: '/plugins/x/state', classify: () => ({ state: 'idle' }) })
    again()
    assert.equal(fetchMock.calls.length, 0, 'rejected descriptors never issue any request')
    h.close()
  })

  await astep('v2 adapter: a custom non-AgentTeams plugin registers a read-only GET descriptor and drives its own confirm card', async () => {
    let ticket = { status: 'waiting', ticket: 'T-100' }
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/ticket-desk/queue') === 0) {
        const u = new URL(url, 'http://localhost')
        const sid = u.searchParams.get('session')
        return v2Res({ view: 'compact', data: { byId: { [sid]: ticket } } })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fetch: fetchMock })
    const unregister = v2Register(h, {
      id: 'ticket-desk',
      endpoint: '/plugins/ticket-desk/queue',
      query: { session: '{sessionId}', view: 'compact' },
      select(body) { return body && body.view === 'compact' ? body.data : null },
      classify(body, ctx) {
        const rec = body && body.byId && body.byId[ctx.sessionId]
        if (!rec) return { state: 'unknown' }
        if (rec.status === 'waiting') {
          return {
            state: 'needs-user', requestKey: rec.ticket, kind: 'ticket',
            title: '工单等待你确认', detail: '工单 #' + rec.ticket + ' 需要处理', osLabel: '工单待确认', eyebrow: '外部工单待确认',
          }
        }
        if (rec.status === 'working') return { state: 'busy' }
        return { state: 'idle' }
      },
    })
    h.addSession('A', { title: '工单会话' })
    runComplete(h, 'A')
    await microtasks(20)
    const ticketCalls = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/ticket-desk/queue') === 0)
    assert.ok(ticketCalls.length >= 1, 'custom adapter probed at turn end')
    const first = ticketCalls[0]
    assert.equal(first.url, '/plugins/ticket-desk/queue?session=A&view=compact')
    assert.equal(first.init.method, 'GET')
    assert.equal(first.init.body, undefined)
    assert.equal(first.init.headers, undefined, 'fresh gate probe is unconditional')
    assert.ok(fetchMock.calls.some((c) => c.url === '/plugins/dsh-agent-teams/state?session=A&summary=1'), 'built-in AgentTeams adapter still probed alongside')
    assert.equal(h.ofType('done').length, 0, 'needs-user suppresses the done card')
    assert.equal(h.ofType('error').length, 0)
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'exactly one adapter confirm card')
    const t = confirms[0]
    assert.equal(t.demo, false)
    assert.equal(t.source, 'ticket-desk', 'card attributed to the custom adapter id')
    assert.equal(t.sessionId, 'A')
    assert.equal(t.title, '工单会话')
    assert.equal(t.requestKey, 'T-100')
    assert.equal(t.eyebrow, '外部工单待确认')
    assert.equal(t.heading, '工单等待你确认')
    assert.equal(t.detail, '工单 #T-100 需要处理')
    assert.equal(t.actionLabel, '去确认')
    const note = h.notifications[h.notifications.length - 1]
    assert.ok(note, 'adapter confirm raised a system notification while DSH was unfocused')
    assert.equal(note.title, '⏳ 工单待确认 · DeepSeek Harness')
    assert.equal(note.opts.body, '工单会话 — 工单 #T-100 需要处理')
    assert.equal(note.closed, false)
    // Primary action: opens the session and removes the card; it never answers the plugin request.
    const root = v2Root(h, t)
    const act = v2First(root, (n) => v2HasClass(n, 'dtn-action'))
    assert.ok(v2Text(act).indexOf('去确认') === 0, 'primary action keeps the shared 去确认 label')
    v2Click(act)
    await microtasks(4)
    assert.deepEqual(h.opened, ['A'])
    assert.equal(h.toasts().length, 0, 'primary action dismisses the local reminder')
    assert.equal(note.closed, true, 'dismissing also closes the OS notification')
    // Another turn-end without a new running phase: the same waiting ticket is not re-announced.
    h.setReading('A', { completedTurn: 2 })
    await microtasks(20)
    assert.equal(h.ofType('confirm').length, 0, 'same session + same requestKey is not announced twice')
    assert.equal(h.ofType('done').length, 0, 'still waiting → no done')
    // Backend starts working → internal progress, still silent; completion is deferred.
    ticket = { status: 'working' }
    runComplete(h, 'A')
    await microtasks(20)
    assert.equal(h.ofType('done').length, 0, 'busy adapter suppresses done')
    assert.equal(h.ofType('confirm').length, 0)
    // Backend becomes idle → the deferred completion is released, with a normal done card.
    ticket = { status: 'resolved' }
    runComplete(h, 'A')
    await microtasks(20)
    assert.equal(h.ofType('confirm').length, 0)
    const dones = h.ofType('done')
    assert.ok(dones.length >= 1, 'idle lets the normal completion through')
    assert.equal(dones[0].title, '工单会话')
    assert.equal(dones[0].source, null)
    // A new ticket id is a new signal and notifies again.
    ticket = { status: 'waiting', ticket: 'T-200' }
    runComplete(h, 'A')
    await microtasks(20)
    const again = h.ofType('confirm')
    assert.equal(again.length, 1, 'new requestKey notifies again')
    assert.equal(again[0].requestKey, 'T-200')
    assert.equal(again[0].source, 'ticket-desk')
    assert.equal(again[0].detail, '工单 #T-200 需要处理')
    // Unregistering stops further probes for the custom adapter.
    unregister()
    const before = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/ticket-desk/queue') === 0).length
    h.setReading('A', { completedTurn: 5 })
    await microtasks(20)
    const after = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/ticket-desk/queue') === 0).length
    assert.equal(after, before, 'unregistered adapter is never probed again')
    h.close()
  })

  await astep('v2 core priority: a new core pending clears an adapter confirm and suppresses adapter probes until it is resolved', async () => {
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/ext-board/state') === 0) {
        return v2Res({ session: { waiting: true, ticket: 'ext-1' } })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    v2Register(h, {
      id: 'ext-board',
      endpoint: '/plugins/ext-board/state',
      // query may also be a function receiving the session id.
      query(sessionId) { return { session: sessionId } },
      classify(body) {
        if (!body || typeof body !== 'object' || !body.session) return { state: 'unknown' }
        return body.session.waiting ? { state: 'needs-user', requestKey: body.session.ticket } : { state: 'idle' }
      },
    })
    h.addSession('A', { title: '会话甲' })
    h.setStatus('A', { running: true })
    assert.equal(fetchMock.calls.length, 0, 'a fresh poller waits one interval before its first probe')
    h.advance(1500)
    await microtasks(30)
    const active = h.ofType('confirm')
    assert.equal(active.length, 1, 'adapter confirm raised by polling while the session runs')
    const extCall = fetchMock.calls.find((c) => c.url.indexOf('/plugins/ext-board/state') === 0)
    assert.ok(extCall, 'custom adapter was polled')
    assert.equal(extCall.url, '/plugins/ext-board/state?session=A', 'function query + session placeholder build the GET URL')
    assert.equal(active[0].source, 'ext-board')
    assert.equal(active[0].heading, '有插件请求等你确认', 'custom adapter without copy gets the generic adapter wording')
    assert.equal(active[0].detail, '已注册的插件状态显示有事项等待你处理，点击回到会话查看')
    assert.equal(active[0].requestKey, 'ext-1')
    // Core pending arrives while the adapter card is on screen.
    const callsBefore = fetchMock.calls.length
    h.setStatus('A', { pendingInteraction: { kind: 'approval', key: 'core-now', toolName: 'bash' } })
    const mixed = h.ofType('confirm')
    assert.equal(mixed.length, 1, 'adapter confirm replaced by the core confirmation')
    assert.equal(mixed[0].source, null)
    assert.equal(mixed[0].requestKey, 'core-now')
    assert.equal(mixed[0].heading, '需要你授权')
    h.advance(30000)
    await microtasks(30)
    assert.equal(fetchMock.calls.length, callsBefore, 'no adapter probe while the core interaction is pending')
    assert.equal(h.ofType('confirm').length, 1, 'adapter never stacks a second confirm beside core pending')
    // Core interaction answered/disappears → adapter is polled again and may re-surface.
    h.setStatus('A', { pendingInteraction: undefined })
    assert.equal(h.ofType('confirm').length, 0, 'clearing core pending clears the core card')
    h.advance(1500)
    await microtasks(30)
    const back = h.ofType('confirm')
    assert.equal(back.length, 1, 'adapter confirm comes back after the core pending is gone')
    assert.equal(back[0].source, 'ext-board')
    assert.equal(back[0].requestKey, 'ext-1')
    h.close()
  })


  // ==================================== v2 polling scheduler (fast/discovery)
  await astep('v2 polling: a running session is fast-polled at 1.5s per adapter; in-flight requests never overlap; timeouts recover', async () => {
    const pendingPulse = []
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/pulse/state') === 0) {
        return new Promise(function (resolve) { pendingPulse.push(resolve) })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const pulseCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/pulse/state') === 0).length
    v2Register(h, {
      id: 'pulse', endpoint: '/plugins/pulse/state', timeoutMs: 2500,
      classify(body) { return body && body.holder === 'idle' ? { state: 'idle' } : { state: 'unknown' } },
    })
    h.addSession('A', { title: '会话甲' })
    h.advance(60000)
    await microtasks(20)
    assert.equal(fetchMock.calls.length, 0, 'idle sessions with no activity are never polled')
    h.setStatus('A', { running: true })
    assert.equal(fetchMock.calls.length, 0, 'new pollers wait one interval before the first probe')
    h.advance(1499)
    await microtasks(20)
    assert.equal(fetchMock.calls.length, 0)
    h.advance(1)
    await microtasks(30)
    assert.equal(pulseCalls(), 1)
    const firstPulse = fetchMock.calls.find((c) => c.url.indexOf('/plugins/pulse/state') === 0)
    assert.ok(firstPulse, 'pulse adapter was polled')
    assert.equal(firstPulse.url, '/plugins/pulse/state?session=A')
    assert.equal(firstPulse.init.method, 'GET')
    // The request is still hanging: no second request while it is in flight, even past one interval.
    h.advance(2000)
    await microtasks(30)
    assert.equal(pulseCalls(), 1, 'in-flight probe is never duplicated')
    // Timeout at 2500ms after the request → treated as unknown, next probe after one 1.5s interval.
    h.advance(500)
    await microtasks(30)
    assert.equal(pulseCalls(), 1, 'timeout itself does not start a new request')
    h.advance(1499)
    await microtasks(30)
    assert.equal(pulseCalls(), 1, 'next probe is scheduled one backoff interval after the failure')
    h.advance(1)
    await microtasks(20)
    assert.equal(pulseCalls(), 2, 'retry after the timeout backoff')
    pendingPulse[1](v2Res({ holder: 'idle' }))
    await microtasks(30)
    h.advance(1500)
    await microtasks(20)
    assert.equal(pulseCalls(), 3, 'a successful read restores the 1.5s fast cadence')
    pendingPulse[2](v2Res({ holder: 'idle' }))
    await microtasks(20)
    h.close()
  })

  await astep('v2 polling: a hidden page pauses every probe; visible again or refocusing probes immediately', async () => {
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/beat/state') === 0) return v2Res({ holder: 'idle' })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const beatCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/beat/state') === 0).length
    const teamCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/dsh-agent-teams/state') === 0).length
    v2Register(h, {
      id: 'beat', endpoint: '/plugins/beat/state',
      classify(body) { return body && body.holder === 'idle' ? { state: 'idle' } : { state: 'unknown' } },
    })
    h.addSession('A', { title: '会话甲' })
    h.setStatus('A', { running: true })
    h.advance(1500)
    await microtasks(40)
    assert.equal(beatCalls(), 1)
    assert.equal(teamCalls(), 1, 'built-in adapter is polled on the same cadence')
    // Document becomes hidden: all poll timers are paused.
    h.hidePage()
    h.advance(30000)
    await microtasks(30)
    assert.equal(beatCalls(), 1, 'no probe while hidden')
    assert.equal(teamCalls(), 1)
    assert.equal(fetchMock.calls.length, 2)
    assert.equal(h.pendingTimers(), 0, 'no polling timer remains scheduled while hidden')
    // Visible again → immediate probe (no waiting for the next interval).
    h.showPage()
    assert.equal(beatCalls(), 1, 'probe is scheduled asynchronously, not synchronously inside the event')
    h.advance(1)
    await microtasks(40)
    assert.equal(beatCalls(), 2, 'immediate catch-up probe on becoming visible')
    assert.equal(teamCalls(), 2)
    // Blur while still visible keeps polling; focusing back probes immediately again.
    h.advance(100)
    h.blurWindow()
    h.focusWindow()
    assert.equal(beatCalls(), 2)
    h.advance(1)
    await microtasks(40)
    assert.equal(beatCalls(), 3, 'immediate catch-up probe when focus returns')
    // Normal fast cadence continues afterwards.
    h.advance(1500)
    await microtasks(40)
    assert.equal(beatCalls(), 4)
    h.close()
  })

  await astep('v2 fail-open: network error, HTTP error, bad/oversize payloads, throwing or invalid classifiers never suppress done', async () => {
    const cases = [
      { name: 'network error', respond: () => ({ __throw: true }) },
      {
        name: 'HTTP 500',
        respond: () => ({ ok: false, status: 500, headers: { get: () => null }, text: () => Promise.resolve('{}') }),
      },
      {
        name: 'HTTP 200 with ok:false',
        respond: () => ({ ok: false, status: 200, headers: { get: () => null }, text: () => Promise.resolve('{"holder":"idle"}') }),
      },
      { name: 'invalid JSON', respond: () => v2Res('{not json') },
      { name: 'JSON null', respond: () => v2Res('null') },
      { name: 'oversized body', respond: () => v2Res({ holder: 'idle', pad: 'x'.repeat(5000) }) },
      {
        name: 'oversized content-length',
        respond: () => ({ ok: true, status: 200, headers: { get: (n) => (String(n).toLowerCase() === 'content-length' ? '999999' : null) }, text: () => Promise.resolve('{"holder":"idle"}') }),
      },
      { name: 'missing method on response', respond: () => ({ ok: true, status: 200 }) },
      { name: 'wrong schema', respond: () => v2Res({ something: 'else' }) },
      { name: 'classifier throws', respond: () => v2Res({ holder: 'boom' }) },
      { name: 'classifier returns garbage state', respond: () => v2Res({ holder: 'weird' }) },
      { name: 'classifier returns null', respond: () => v2Res({ holder: 'null' }) },
    ]
    for (const c of cases) {
      const fetchMock = v2Fetch(function (url) {
        if (url.indexOf('/plugins/flaky/state') === 0) return c.respond()
        return v2Res({ teams: [] })
      })
      const h = createHarness({ fetch: fetchMock })
      const off = v2Register(h, {
        id: 'flaky',
        endpoint: '/plugins/flaky/state',
        maxBytes: 1024,
        classify(body) {
          if (!body || typeof body !== 'object') return { state: 'unknown' }
          if (body.holder === 'boom') throw new Error('bad classifier')
          if (body.holder === 'weird') return { state: 'definitely-needs-user!!' }
          if (body.holder === 'null') return null
          return { state: 'idle' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      runComplete(h, 'A')
      await microtasks(40)
      assert.ok(fetchMock.calls.some((x) => x.url.indexOf('/plugins/flaky/state') === 0), c.name + ': adapter was probed')
      assert.equal(h.ofType('done').length, 1, c.name + ': done is still announced (fail-open)')
      assert.equal(h.ofType('confirm').length, 0, c.name + ': no confirmation invented')
      assert.equal(h.ofType('error').length, 0, c.name + ': never misclassified as error')
      off()
      h.close()
    }
  })

  await astep('v2 polling: repeated failures back off 1.5s→3s→6s→12s for a running session and reset after a successful read', async () => {
    let mode = 'fail'
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/flaky/state') === 0) {
        if (mode === 'fail') return { __throw: true }
        return v2Res({ holder: 'idle' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const flakyCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/flaky/state') === 0).length
    v2Register(h, {
      id: 'flaky', endpoint: '/plugins/flaky/state',
      classify(body) { return body && body.holder === 'idle' ? { state: 'idle' } : { state: 'unknown' } },
    })
    h.addSession('A', { title: '会话甲' })
    h.setStatus('A', { running: true })
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 1, 'first poll at +1.5s')
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 2, 'second poll at +3.0s (1.5s backoff)')
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 2, 'no poll halfway through the 3s backoff')
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 3, 'third poll at +6.0s (3s backoff)')
    h.advance(3000)
    await microtasks(40)
    assert.equal(flakyCalls(), 3, 'no poll halfway through the 6s backoff')
    h.advance(3000)
    await microtasks(40)
    assert.equal(flakyCalls(), 4, 'fourth poll at +12.0s (6s backoff)')
    h.advance(6000)
    await microtasks(40)
    assert.equal(flakyCalls(), 4, 'no poll halfway through the 12s backoff')
    h.advance(6000)
    await microtasks(40)
    assert.equal(flakyCalls(), 5, 'fifth poll at +24.0s (12s backoff)')
    h.advance(11999)
    await microtasks(40)
    assert.equal(flakyCalls(), 5, 'backoff is capped at 12s')
    h.advance(1)
    await microtasks(40)
    assert.equal(flakyCalls(), 6, 'sixth poll at +36.0s')
    mode = 'ok'
    h.advance(12000)
    await microtasks(40)
    assert.equal(flakyCalls(), 7, 'a successful retry resets the failure counter')
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 8, 'fast cadence restored after success')
    h.advance(1500)
    await microtasks(40)
    assert.equal(flakyCalls(), 9)
    assert.equal(h.ofType('done').length, 0, 'no done card without a completed turn')
    assert.equal(h.toasts().length, 0)
    h.close()
  })


  await astep('v2 polling: ETag/If-None-Match makes unchanged adapter state cheap (304 keeps the card, no re-notify); completion gates always read fresh', async () => {
    let tickets = true
    let ticket = 'E-1'
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/meta/state') === 0) {
        const inm = init.headers && init.headers['If-None-Match']
        if (tickets && inm === '"v1"') {
          return {
            ok: false, status: 304,
            headers: { get(name) { return String(name).toLowerCase() === 'etag' ? '"v1"' : null } },
            text: () => Promise.resolve(''),
          }
        }
        return v2Res({ holder: 'waiting', ticket }, { etag: '"v1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const metaCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/meta/state') === 0)
    v2Register(h, {
      id: 'meta', endpoint: '/plugins/meta/state',
      classify(body) {
        if (!body || typeof body !== 'object') return { state: 'unknown' }
        if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
        if (body.holder === 'idle') return { state: 'idle' }
        return { state: 'unknown' }
      },
    })
    h.addSession('A', { title: '会话甲' })
    h.setStatus('A', { running: true })
    h.advance(1500)
    await microtasks(40)
    assert.equal(metaCalls().length, 1)
    assert.equal(metaCalls()[0].init.headers, undefined, 'first read has no cached validator')
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1)
    const firstId = confirms[0].id
    const notified = h.notifications.length
    assert.equal(notified, 1)
    // Second poll: server answers 304 because If-None-Match matches.
    h.advance(1500)
    await microtasks(40)
    assert.equal(metaCalls().length, 2)
    assert.equal(metaCalls()[1].init.headers['If-None-Match'], '"v1"')
    assert.equal(h.ofType('confirm').length, 1, '304 keeps the existing card')
    assert.equal(h.ofType('confirm')[0].id, firstId, 'card is not recreated on 304')
    assert.equal(h.notifications.length, notified, '304 does not re-notify')
    h.advance(1500)
    await microtasks(40)
    assert.equal(metaCalls().length, 3)
    assert.equal(metaCalls()[2].init.headers['If-None-Match'], '"v1"')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.notifications.length, notified)
    // A completed turn keeps a still-waiting, already digested ticket on screen;
    // the completion gate itself must be a fresh unconditional read (never 304).
    tickets = false
    const beforeGate = metaCalls().length
    runComplete(h, 'A')
    await microtasks(80)
    assert.ok(metaCalls().length > beforeGate, 'gate read issued')
    const gateCall = metaCalls()[beforeGate]
    assert.equal(gateCall.init.headers, undefined, 'gate GET carries no If-None-Match')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].id, firstId, 'same waiting ticket keeps its existing card across the turn end')
    assert.equal(h.notifications.length, notified, 'no duplicate OS notification for the same digested ticket')
    // A different ticket appears while the session is still followed: it is a new signal and notifies again.
    ticket = 'E-2'
    h.advance(1500)
    await microtasks(120)
    assert.equal(metaCalls()[metaCalls().length - 1].init.headers['If-None-Match'], '"v1"', 'follow-up polls still send the cached validator')
    const next = h.ofType('confirm')
    assert.equal(next.length, 1, 'new requestKey replaces the old adapter confirmation')
    assert.equal(next[0].requestKey, 'E-2')
    assert.notEqual(next[0].id, firstId)
    assert.ok(h.notifications.length > notified, 'a new ticket notifies again')
    h.close()
  })

  await astep('v2 polling: multiple sessions are isolated — only active ones are probed, core pending sessions are not, same keys never duplicate, resolutions only clear their own session', async () => {
    const waiting = new Map([['A', 'T-A'], ['B', 'T-B']])
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/hub/state') === 0) {
        const m = /[?&]session=([^&]+)/.exec(url)
        const sid = m ? decodeURIComponent(m[1]) : ''
        const ticket = waiting.get(sid)
        return v2Res(ticket ? { holder: 'waiting', ticket } : { holder: 'idle' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    const hubCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/hub/state') === 0)
    const hubSessions = () => hubCalls().map((c) => /[?&]session=([^&]+)/.exec(c.url)[1]).sort()
    v2Register(h, {
      id: 'hub', endpoint: '/plugins/hub/state',
      classify(body) {
        if (!body || typeof body !== 'object') return { state: 'unknown' }
        if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
        if (body.holder === 'idle') return { state: 'idle' }
        return { state: 'unknown' }
      },
    })
    h.addSession('A', { title: '会话甲' })
    h.addSession('B', { title: '会话乙' })
    h.addSession('C', { title: '会话丙' })
    h.advance(30000)
    await microtasks(20)
    assert.equal(fetchMock.calls.length, 0, 'no activity → no polling at all')

    h.setStatus('A', { running: true })
    h.setStatus('B', { pendingInteraction: { kind: 'approval', key: 'core-B', title: '批准工具执行', summary: 'run shell' } })
    h.advance(1500)
    await microtasks(80)
    assert.deepEqual(hubSessions(), ['A'], 'only the running session is probed; the session with a core pending prompt is left to the core channel')
    let confirms = h.ofType('confirm')
    assert.equal(confirms.length, 2, 'one adapter confirmation for A plus one core confirmation for B')
    const aCard = confirms.find((t) => t.sessionId === 'A')
    const bCore = confirms.find((t) => t.sessionId === 'B')
    assert.ok(aCard && bCore)
    assert.equal(aCard.source, 'hub')
    assert.equal(aCard.requestKey, 'T-A')
    assert.equal(aCard.title, '会话甲')
    assert.equal(bCore.source, null, 'core pending is never attributed to an adapter')
    const aCardId = aCard.id

    // The core prompt is answered: its card clears, and B still is not polled.
    h.setStatus('B', { pendingInteraction: null })
    assert.equal(h.ofType('confirm').length, 1)
    h.advance(1500)
    await microtasks(80)
    assert.deepEqual(hubSessions(), ['A', 'A'], 'B has no activity to follow and is not probed')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].id, aCardId, 'same key on the next poll does not duplicate or recreate the card')

    // B finishes a turn while its plugin reports a waiting ticket → adapter confirm for B.
    runComplete(h, 'B')
    await microtasks(100)
    confirms = h.ofType('confirm')
    assert.equal(confirms.length, 2)
    const bCard = confirms.find((t) => t.sessionId === 'B')
    assert.ok(bCard)
    assert.equal(bCard.source, 'hub')
    assert.equal(bCard.requestKey, 'T-B')
    assert.equal(bCard.title, '会话乙')
    assert.equal(h.ofType('done').length, 0, 'a waiting adapter takes over the completion')
    const bCardId = bCard.id
    h.advance(1500)
    await microtasks(120)
    assert.deepEqual(hubSessions(), ['A', 'A', 'A', 'B', 'B'], 'both A and B are followed in the same tick (the extra B is the completion-gate read); B continues at the fast cadence because it needs the user')
    confirms = h.ofType('confirm')
    assert.equal(confirms.length, 2)
    assert.equal(confirms.find((t) => t.sessionId === 'A').id, aCardId)
    assert.equal(confirms.find((t) => t.sessionId === 'B').id, bCardId)

    // A's ticket is resolved on the server → only A's card clears.
    waiting.delete('A')
    h.advance(1500)
    await microtasks(120)
    confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'A cleared, B stays')
    assert.equal(confirms[0].sessionId, 'B')
    assert.equal(confirms[0].requestKey, 'T-B')
    assert.equal(confirms[0].source, 'hub')

    // A's turn completes while its adapters are idle → done for A, B untouched.
    runComplete(h, 'A')
    await microtasks(120)
    assert.equal(h.ofType('done').length, 1)
    assert.equal(h.ofType('done')[0].title, '会话甲')
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].sessionId, 'B', 'completion of A never clears B confirmation')

    // B's ticket resolves → its confirmation clears on the next poll; A's done card remains.
    waiting.delete('B')
    h.advance(1500)
    await microtasks(120)
    assert.equal(h.ofType('confirm').length, 0)
    assert.equal(h.ofType('done').length, 1)
    assert.equal(h.ofType('done')[0].title, '会话甲')
    h.close()
  })

  await astep('v2 discovery: a plan staged only after the turn ended is still found by the low-frequency follow-up poll', async () => {
    let teams = []
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/dsh-agent-teams/state') === 0) return v2Res({ teams })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    h.addSession('A', { title: '团队会话' })
    runComplete(h, 'A')
    await microtasks(80)
    assert.equal(h.ofType('done').length, 1, 'turn end with no team activity announces done')
    assert.equal(h.ofType('confirm').length, 0)
    const gateCalls = fetchMock.calls.length
    assert.ok(gateCalls >= 1)
    assert.equal(fetchMock.calls[0].url, '/plugins/dsh-agent-teams/state?session=A&summary=1')

    // First discovery probe still sees no team activity.
    h.advance(1500)
    await microtasks(80)
    const afterFirstProbe = fetchMock.calls.length
    assert.ok(afterFirstProbe > gateCalls, 'recent session keeps a low-frequency discovery poller alive')
    assert.equal(h.ofType('confirm').length, 0)

    // The plan is staged AFTER the turn ended: no DSH status event announces it.
    teams = TEAM_REVIEW.teams
    h.advance(10000)
    await microtasks(100)
    assert.equal(fetchMock.calls.length, afterFirstProbe + 1, 'discovery poll runs about every 10s while the session is recent')
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'late staged plan is discovered without any turn event')
    assert.equal(confirms[0].type, 'confirm')
    assert.equal(confirms[0].source, 'team')
    assert.equal(confirms[0].requestKey, 'team-1|awaiting_review')
    assert.equal(confirms[0].eyebrow, '需要你确认')
    assert.equal(confirms[0].heading, '团队方案待你确认')
    assert.equal(confirms[0].title, '团队会话')
    assert.equal(h.ofType('done').length, 1)
    const teamCardId = confirms[0].id

    // Known needs-user escalates to fast polling, but the same signal never duplicates.
    h.advance(1500)
    await microtasks(100)
    assert.equal(h.ofType('confirm').length, 1)
    assert.equal(h.ofType('confirm')[0].id, teamCardId)
    h.advance(1500)
    await microtasks(100)
    assert.equal(h.ofType('confirm').length, 1)

    // The plan is approved (staged → gone): the next poll clears the confirmation.
    teams = []
    h.advance(1500)
    await microtasks(100)
    assert.equal(h.ofType('confirm').length, 0)
    assert.equal(h.ofType('done').length, 1)
    h.close()
  })

  await astep('v2 discovery: the low-frequency poller stops once the recent window expires and nothing else needs following', async () => {
    const fetchMock = v2Fetch(function () { return v2Res({ teams: [] }) })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    h.addSession('A', { title: '会话甲' })
    runComplete(h, 'A')
    await microtasks(80)
    assert.equal(h.ofType('done').length, 1)
    assert.equal(fetchMock.calls.length, 1, 'only the completion gate ran')
    h.advance(1500)
    await microtasks(100)
    assert.equal(fetchMock.calls.length, 2, 'first discovery probe 1.5s after turn end')
    for (let i = 0; i < 6; i++) {
      h.advance(10000)
      await microtasks(100)
      assert.equal(fetchMock.calls.length, 3 + i, 'next discovery probe #' + (i + 2))
    }
    assert.equal(fetchMock.calls.length, 8)
    assert.equal(h.pendingTimers(), 0, 'no poll timer remains after the recent window expired')
    h.advance(120000)
    await microtasks(60)
    assert.equal(fetchMock.calls.length, 8, 'no polling while nothing needs following')
    assert.equal(h.ofType('done').length, 1)
    h.close()
  })

  await astep('v2.2 return + polling: a team confirmation folds on return and stays compact; the next poll does not duplicate it, a new plan still notifies', async () => {
    let teams = TEAM_REVIEW.teams
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/dsh-agent-teams/state') === 0) return v2Res({ teams })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    h.addSession('A', { title: '团队会话' })
    runComplete(h, 'A')
    await microtasks(80)
    const confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1)
    assert.equal(confirms[0].source, 'team')
    assert.equal(confirms[0].requestKey, 'team-1|awaiting_review')
    assert.equal(fetchMock.calls[0].url, '/plugins/dsh-agent-teams/state?session=A&summary=1')
    const callsAfterGate = fetchMock.calls.length

    // Leave DSH and come back: the team confirmation folds to its compact bar
    // and stays on screen; the next immediate catch-up probe must not duplicate it.
    h.blurWindow()
    h.focusWindow()
    assert.equal(h.ofType('confirm')[0].collapsed, true, 'return folds the team confirmation')
    assert.equal(h.ofType('confirm')[0].leaving, false, 'return never dismisses the team confirmation')
    h.advance(190)
    await microtasks(120)
    assert.equal(h.toasts().length, 1, 'folded team confirmation remains')
    assert.ok(fetchMock.calls.length > callsAfterGate, 'returning triggers an immediate catch-up probe')
    assert.equal(h.ofType('confirm').length, 1, 'the already announced team signal does not duplicate on the catch-up probe')
    assert.equal(h.ofType('confirm')[0].requestKey, 'team-1|awaiting_review')
    assert.equal(h.ofType('confirm')[0].collapsed, true)
    assert.equal(h.ofType('done').length, 0)

    const callsAfterReturn = fetchMock.calls.length
    h.advance(1500)
    await microtasks(120)
    assert.ok(fetchMock.calls.length > callsAfterReturn, 'polling keeps following the session at the fast cadence')
    assert.equal(h.ofType('confirm').length, 1, 'same signalKey stays folded, not re-announced or removed, on later polls')
    assert.equal(h.ofType('confirm')[0].requestKey, 'team-1|awaiting_review')
    assert.equal(h.ofType('confirm')[0].collapsed, true)

    // A brand new plan (new signalKey) is allowed to notify again.
    teams = TEAM_REVIEW_B.teams
    h.advance(1500)
    await microtasks(120)
    const again = h.ofType('confirm')
    assert.equal(again.length, 1, 'new plan notifies again')
    assert.equal(again[0].source, 'team')
    assert.equal(again[0].requestKey, 'team-2|awaiting_review')
    assert.equal(again[0].title, '团队会话')
    assert.equal(again[0].collapsed, false, 'a new plan gets a fresh expanded card')
    h.close()
  })


  await astep('v2 polling: a still-waiting adapter confirmation survives unrelated status publishes during the same running turn; only a new turn supersedes it', async () => {
    let waiting = true
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/ticket/state') === 0) return v2Res(waiting ? { holder: 'waiting', ticket: 'W-1' } : { holder: 'idle' })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    v2Register(h, {
      id: 'ticket', endpoint: '/plugins/ticket/state',
      classify(body) {
        if (!body || typeof body !== 'object') return { state: 'unknown' }
        if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
        if (body.holder === 'idle') return { state: 'idle' }
        return { state: 'unknown' }
      },
    })
    h.addSession('A', { title: '会话甲' })
    h.addSession('X', { title: '其它会话' })
    h.setStatus('A', { running: true })
    h.advance(1500)
    await microtasks(100)
    let confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1)
    assert.equal(confirms[0].source, 'ticket')
    assert.equal(confirms[0].requestKey, 'W-1')
    const firstId = confirms[0].id
    const notified = h.notifications.length

    // Unrelated status traffic while A is still running: a refresh for A itself and activity on another session.
    h.setStatus('A', {})
    h.setStatus('X', { running: true })
    await microtasks(80)
    confirms = h.ofType('confirm')
    assert.equal(confirms.length, 1, 'still-waiting adapter confirmation is persistent')
    assert.equal(confirms.filter((t) => t.sessionId === 'A')[0].id, firstId, 'same card instance, not recreated')
    assert.equal(h.ofType('done').length, 0)

    // A's turn ends while the ticket is still waiting: the confirmation suppresses done and keeps its digest.
    runComplete(h, 'A')
    await microtasks(120)
    confirms = h.ofType('confirm')
    assert.equal(confirms.filter((t) => t.sessionId === 'A').length, 1)
    assert.equal(confirms.filter((t) => t.sessionId === 'A')[0].id, firstId)
    assert.equal(h.ofType('done').length, 0, 'a waiting ticket still suppresses the completion')
    assert.equal(h.notifications.length, notified, 'no re-notification for the same ticket')

    // A genuinely new turn starts: the previous request is superseded. The ticket is still pending, so the
    // completion gate announces it again as a fresh confirmation.
    h.setStatus('A', { running: true })
    assert.equal(h.ofType('confirm').filter((t) => t.sessionId === 'A').length, 0, 'new turn supersedes the old confirmation')
    runComplete(h, 'A')
    await microtasks(120)
    confirms = h.ofType('confirm').filter((t) => t.sessionId === 'A')
    assert.equal(confirms.length, 1, 'still pending after the new turn → announced again')
    assert.equal(confirms[0].requestKey, 'W-1')
    assert.notEqual(confirms[0].id, firstId, 'fresh card for the new turn')
    assert.equal(h.ofType('done').filter((t) => t.sessionId === 'A').length, 0)

    // Ticket resolved → next poll clears it.
    waiting = false
    h.advance(1500)
    await microtasks(120)
    assert.equal(h.ofType('confirm').filter((t) => t.sessionId === 'A').length, 0)
    h.close()
  })

  // ============================================ v2 repair round 2 (R1–R5)
  // Simulates a Fetch 304 (no body) carrying a validator.
  function v2NotModified(etag) {
    return {
      ok: false,
      status: 304,
      headers: { get(name) { return String(name).toLowerCase() === 'etag' ? etag : null } },
      text() { return Promise.reject(new Error('304 has no body')) },
      json() { throw new Error('304 has no body') },
    }
  }
  // Simulates a streaming Fetch Response: real `body.getReader()` but no
  // text()/json() path, and counters proving the engine read chunk-by-chunk.
  function v2StreamRes(chunks, headers, track) {
    const hmap = headers || {}
    return {
      ok: true,
      status: 200,
      headers: {
        get(name) {
          const k = String(name).toLowerCase()
          if (Object.prototype.hasOwnProperty.call(hmap, k)) return hmap[k]
          return null
        },
      },
      body: {
        cancel() { track.cancelled += 1; return Promise.resolve() },
        getReader() {
          let i = 0
          return {
            read() {
              track.reads += 1
              if (i < chunks.length) return Promise.resolve({ done: false, value: chunks[i++] })
              return Promise.resolve({ done: true, value: undefined })
            },
            cancel() { track.cancelled += 1; return Promise.resolve() },
          }
        },
      },
      text() { track.textCalls += 1; throw new Error('text() must never be called for a streaming body') },
      json() { track.jsonCalls += 1; throw new Error('json() must never be called for a streaming body') },
    }
  }

  await astep('v2.2 return: a blur that only moves focus into a same-page iframe is not leaving; a real blur→focus folds cards into compact bars without removing them', async () => {
    const h = createHarness({ fakeTimers: true })
    try {
      h.addSession('A', { title: '会话甲' })
      runComplete(h, 'A')
      assert.equal(h.toasts().length, 1)
      assert.equal(h.notifications.length, 1)
      const win = h.listenerCounts().win
      // Same-page iframe takes focus: window 'blur' fires, but the document keeps focus.
      h.document.activeElement = { tagName: 'IFRAME' }
      win.dispatch('blur', { type: 'blur' })
      h.advance(500)
      assert.equal(h.toasts()[0].leaving, false, 'iframe blur must not start dismissal')
      h.focusWindow()
      h.advance(500)
      assert.equal(h.toasts().length, 1, 'iframe round-trip keeps the card')
      assert.equal(h.toasts()[0].collapsed, false)
      assert.equal(h.toasts()[0].leaving, false)
      assert.equal(h.notifications[0].closed, false, 'iframe round-trip does not close the OS toast')

      // Only an iframe active element is ignored while the document is focused:
      // a non-iframe blur counts as leaving, so coming back folds the card.
      h.document.activeElement = { tagName: 'DIV' }
      win.dispatch('blur', { type: 'blur' })
      h.focusWindow()
      assert.equal(h.toasts()[0].collapsed, true, 'a non-iframe blur counts as leaving and folds on return')
      assert.equal(h.toasts()[0].leaving, false, 'the folded card is not dismissed')
      assert.equal(h.notifications[0].closed, true)
      h.advance(190)
      h.advance(60000)
      assert.equal(h.toasts().length, 1, 'folded reminder survives after return')

      // Real blur (document.hasFocus() === false), even if activeElement still says IFRAME.
      h.document.activeElement = { tagName: 'IFRAME' }
      runComplete(h, 'A')
      assert.equal(h.toasts().length, 2, 'second completion raised another card')
      const card = h.toasts()[1]
      assert.ok(card)
      assert.equal(card.collapsed, false)
      const notif = h.notifications[h.notifications.length - 1]
      h.blurWindow()
      h.advance(500)
      assert.equal(h.toasts().length, 2, 'cards stay while the user is away')
      assert.equal(card.collapsed, false)
      assert.equal(card.leaving, false)
      h.focusWindow()
      assert.equal(card.collapsed, true, 'a real blur→focus folds the card')
      assert.equal(card.leaving, false, 'a real blur→focus does not dismiss the card')
      assert.equal(notif.closed, true, 'the OS toast is closed on return')
      h.advance(190)
      h.advance(60000)
      assert.equal(h.toasts().length, 2, 'both reminders remain as compact bars')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
    } finally { h.close() }
  })

  await astep('v2 polling ETag: 304 replays the cached waiting signal for the same generation; core pending preemption retires the validator so the adapter confirmation returns after core clears', async () => {
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/meta/state') === 0) {
        if (init.headers && init.headers['If-None-Match'] === '"v1"') return v2NotModified('"v1"')
        return v2Res({ holder: 'waiting', ticket: 'E-1' }, { etag: '"v1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const metaCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/meta/state') === 0)
      v2Register(h, {
        id: 'meta', endpoint: '/plugins/meta/state',
        classify(body) {
          if (!body || typeof body !== 'object') return { state: 'unknown' }
          if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          if (body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      let calls = metaCalls()
      assert.equal(calls.length, 1)
      assert.equal(calls[0].init.headers, undefined, 'first probe is unconditional')
      let confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1)
      assert.equal(confirms[0].source, 'meta')
      assert.equal(confirms[0].requestKey, 'E-1')
      const firstId = confirms[0].id
      const notified = h.notifications.length

      h.advance(1500)
      await microtasks(120)
      calls = metaCalls()
      assert.equal(calls.length, 2, 'second probe runs with the cached validator')
      assert.equal(calls[1].init.headers['If-None-Match'], '"v1"')
      confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'a 304 replays the cached signal without duplicating the card')
      assert.equal(confirms[0].id, firstId)
      assert.equal(h.notifications.length, notified)

      // A new core pending interaction preempts the adapter confirmation.
      h.setStatus('A', { pendingInteraction: { kind: 'approval', key: 'core-1', title: '等待审批', summary: '请批准该操作' } })
      confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'only the core confirmation remains on screen')
      assert.equal(confirms[0].source || null, null)
      assert.equal(confirms[0].requestKey, 'core-1')
      const callsWhileCore = metaCalls().length
      h.advance(1500)
      await microtasks(100)
      assert.equal(metaCalls().length, callsWhileCore, 'no adapter probe while core pending owns the session')

      // Core pending resolved: the still-waiting adapter signal must come back on the next poll.
      h.setStatus('A', { pendingInteraction: undefined })
      assert.equal(h.ofType('confirm').length, 0)
      h.advance(1500)
      await microtasks(140)
      calls = metaCalls()
      assert.equal(calls.length, callsWhileCore + 1)
      assert.equal(calls[calls.length - 1].init.headers, undefined, 'validator was retired with the preempted generation → fresh unconditional GET')
      confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'adapter confirmation is restored after core pending clears')
      assert.equal(confirms[0].source, 'meta')
      assert.equal(confirms[0].requestKey, 'E-1')
      assert.ok(h.notifications.length > notified, 'restored confirmation notifies again as a fresh generation')
      const restoredId = confirms[0].id

      // The fresh generation cached its validator again: 304 keeps the restored card alive.
      h.advance(1500)
      await microtasks(120)
      calls = metaCalls()
      assert.equal(calls[calls.length - 1].init.headers['If-None-Match'], '"v1"')
      assert.equal(h.ofType('confirm').length, 1)
      assert.equal(h.ofType('confirm')[0].id, restoredId)
    } finally { h.close() }
  })

  await astep('v2 polling ETag: a stale 304 from an in-flight poll is ignored after the card generation changes; the next poll reads fresh and announces', async () => {
    let releaseConditional = null
    let conditionalRequests = 0
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/meta/state') === 0) {
        if (init.headers && init.headers['If-None-Match'] === '"v1"') {
          conditionalRequests += 1
          return new Promise(function (resolve) {
            releaseConditional = function () { resolve(v2NotModified('"v1"')) }
          })
        }
        return v2Res({ holder: 'waiting', ticket: 'E-1' }, { etag: '"v1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const metaCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/meta/state') === 0)
      v2Register(h, {
        id: 'meta', endpoint: '/plugins/meta/state',
        classify(body) {
          if (!body || typeof body !== 'object') return { state: 'unknown' }
          if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          if (body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      assert.equal(h.ofType('confirm').length, 1)
      h.advance(1500)
      await microtasks(50)
      assert.equal(conditionalRequests, 1, 'conditional poll is in flight')
      assert.equal(typeof releaseConditional, 'function')

      // A new turn starts while that 304 is still pending: it retires the confirmation generation.
      h.setStatus('A', { running: false })
      await microtasks(8)
      assert.equal(h.ofType('done').length, 0, 'no turn actually completed')
      h.setStatus('A', { running: true })
      assert.equal(h.ofType('confirm').length, 0, 'new turn retired the old card')
      releaseConditional()
      await microtasks(140)
      assert.equal(h.ofType('confirm').length, 0, 'stale 304 must not replay the old generation signal')

      h.advance(1500)
      await microtasks(140)
      const calls = metaCalls()
      assert.equal(calls.length, 3)
      assert.equal(calls[2].init.headers, undefined, 'validator was cleared with the retired generation → fresh GET')
      const confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1)
      assert.equal(confirms[0].source, 'meta')
      assert.equal(confirms[0].requestKey, 'E-1')
    } finally { h.close() }
  })

  await astep('v2 adapter lifecycle: unregistering a still-busy adapter clears its state and releases the completion it was deferring', async () => {
    let holder = 'busy'
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/hold/state') === 0) return v2Res({ holder })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const holdCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/hold/state') === 0).length
      const unregister = v2Register(h, {
        id: 'hold', endpoint: '/plugins/hold/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      assert.equal(holdCalls(), 1)
      runComplete(h, 'A')
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'busy adapter defers the completion')
      assert.equal(h.ofType('error').length, 0)
      const callsBefore = holdCalls()
      assert.ok(callsBefore >= 2, 'the turn-end gate also asked the busy adapter')
      unregister()
      await microtasks(30)
      const done = h.ofType('done')
      assert.equal(done.length, 1, 'unregistering the busy adapter fail-opens and announces the deferred completion')
      assert.equal(done[0].sessionId, 'A')
      assert.equal(done[0].title, '会话甲')
      h.advance(5000)
      await microtasks(30)
      assert.equal(holdCalls(), callsBefore, 'no probe after unregister')
      assert.equal(h.ofType('done').length, 1, 'no duplicate completion')
      assert.equal(h.ofType('error').length, 0)
      holder = 'idle'
    } finally { h.close() }
  })

  await astep('v2 adapter lifecycle: a session leaving the list clears its adapter state, pollers and cached validator; re-adding it idle polls nothing and a fresh run notifies the same key again', async () => {
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/ward/state') === 0) {
        if (init.headers && init.headers['If-None-Match'] === '"v-ward"') return v2NotModified('"v-ward"')
        return v2Res({ holder: 'waiting', ticket: 'W-1' }, { etag: '"v-ward"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const wardCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/ward/state') === 0)
      v2Register(h, {
        id: 'ward', endpoint: '/plugins/ward/state',
        classify(body) {
          if (!body || typeof body !== 'object') return { state: 'unknown' }
          if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          if (body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      assert.equal(wardCalls().length, 1)
      assert.equal(wardCalls()[0].init.headers, undefined)
      assert.equal(h.ofType('confirm').filter((t) => t.source === 'ward').length, 1)
      h.advance(1500)
      await microtasks(120)
      let calls = wardCalls()
      assert.equal(calls.length, 2)
      assert.equal(calls[1].init.headers['If-None-Match'], '"v-ward"', 'the validator was cached for this generation')
      assert.equal(h.ofType('confirm').filter((t) => t.source === 'ward').length, 1)

      h.setStatus('A', { running: false })
      await microtasks(8)
      h.removeSession('A')
      await microtasks(30)
      assert.equal(h.ofType('confirm').length, 0, 'the confirmation card leaves with its session')
      const callsAfterRemove = wardCalls().length

      // The status entry for A is still idle/running=false. Re-adding it must not revive any stale hint.
      h.addSession('A', { title: '会话甲' })
      await microtasks(30)
      h.advance(30000)
      await microtasks(40)
      assert.equal(wardCalls().length, callsAfterRemove, 'no stale fast/discovery polling for the re-added idle session')
      assert.equal(h.ofType('confirm').length, 0)

      // A fresh turn starts: the first probe is unconditional and the still-waiting request notifies again.
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      calls = wardCalls()
      assert.equal(calls.length, callsAfterRemove + 1)
      assert.equal(calls[calls.length - 1].init.headers, undefined, 'cached validator was cleared with the removed session')
      const confirms = h.ofType('confirm').filter((t) => t.source === 'ward')
      assert.equal(confirms.length, 1, 'same key may notify again after the old session left')
      assert.equal(confirms[0].requestKey, 'W-1')
      assert.equal(h.ofType('done').length, 0)
    } finally { h.close() }
  })

  await astep('v2 adapter lifecycle: removing a session with a deferred failed completion drops the queued reminder and its stale busy state', async () => {
    let holder = 'busy'
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/holdfail/state') === 0) return v2Res({ holder })
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const holdCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/holdfail/state') === 0).length
      v2Register(h, {
        id: 'holdfail', endpoint: '/plugins/holdfail/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      assert.equal(holdCalls(), 1)
      runComplete(h, 'A', true)
      await microtasks(160)
      assert.equal(h.ofType('error').length, 0, 'busy defers the failed completion')
      assert.equal(h.ofType('done').length, 0)
      const notified = h.notifications.length
      h.removeSession('A')
      await microtasks(30)
      assert.equal(h.ofType('error').length, 0)
      assert.equal(h.ofType('done').length, 0)

      holder = 'idle'
      h.addSession('A', { title: '会话甲' })
      await microtasks(30)
      const callsAfterAdd = holdCalls()
      h.advance(30000)
      await microtasks(60)
      assert.equal(holdCalls(), callsAfterAdd, 'a removed session keeps no busy state that would restart polling')
      assert.equal(h.ofType('error').length, 0, 'a completion deferred before removal is never delivered after re-adding')
      assert.equal(h.ofType('done').length, 0)
      assert.equal(h.notifications.length, notified)
    } finally { h.close() }
  })

  await astep('v2 polling failure: after three consecutive failures a busy adapter is demoted to unknown and releases the queued failed completion; polling backs off to discovery', async () => {
    let mode = 'busy'
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/flaky/state') === 0) {
        if (mode === 'down') return { __throw: true }
        return v2Res({ holder: 'busy' }, { etag: '"b1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const flakyCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/flaky/state') === 0)
      v2Register(h, {
        id: 'flaky', endpoint: '/plugins/flaky/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(flakyCalls().length, 1, 'first poll sees busy')
      assert.equal(h.ofType('error').length, 0)
      runComplete(h, 'A', true)
      await microtasks(160)
      assert.equal(flakyCalls().length, 2, 'turn-end gate also asked (busy)')
      assert.equal(h.ofType('error').length, 0, 'busy defers the failed completion')
      assert.equal(h.ofType('done').length, 0)

      // The next scheduled poll (1.5s later) starts failing.
      mode = 'down'
      h.advance(1500)
      await microtasks(140)
      assert.equal(flakyCalls().length, 3, 'first failing poll')
      assert.equal(h.ofType('error').length, 0, 'one failure only backs off; busy still trusted')
      h.advance(1500)
      await microtasks(140)
      assert.equal(flakyCalls().length, 4, 'second failing poll after 1.5s backoff')
      assert.equal(h.ofType('error').length, 0, 'two failures still trust last known busy')
      h.advance(3000)
      await microtasks(160)
      assert.equal(flakyCalls().length, 5, 'third failing poll after 3s backoff')
      const errs = h.ofType('error')
      assert.equal(errs.length, 1, 'third consecutive failure demotes busy→unknown and fail-opens the queued error')
      assert.equal(errs[0].sessionId, 'A')
      assert.equal(errs[0].title, '会话甲')
      assert.equal(h.ofType('done').length, 0)

      // No more fast retries once the stale busy hint is no longer trusted.
      h.advance(1500)
      await microtasks(140)
      assert.equal(flakyCalls().length, 5, 'no fast polling after demotion')
      h.advance(8500)
      await microtasks(160)
      assert.equal(flakyCalls().length, 6, 'a single discovery poll runs 10s after the demoting failure')
      assert.equal(h.ofType('error').length, 1, 'later failures never duplicate the completion')
      assert.equal(h.ofType('done').length, 0)
    } finally { h.close() }
  })

  await astep('v2 polling failure: unknown answers never clear a confirmation card already on screen', async () => {
    let mode = 'waiting'
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/soft/state') === 0) {
        if (mode === 'down') return { __throw: true }
        if (init.headers && init.headers['If-None-Match'] === '"s1"') return v2NotModified('"s1"')
        return v2Res({ holder: 'waiting', ticket: 'S-1' }, { etag: '"s1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const softCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/soft/state') === 0).length
      v2Register(h, {
        id: 'soft', endpoint: '/plugins/soft/state',
        classify(body) {
          if (body && body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(120)
      const first = h.ofType('confirm')
      assert.equal(first.length, 1)
      assert.equal(first[0].source, 'soft')
      const firstId = first[0].id
      const notified = h.notifications.length

      mode = 'down'
      h.advance(1500)
      await microtasks(140) // failure 1
      h.advance(1500)
      await microtasks(140) // failure 2
      h.advance(3000)
      await microtasks(160) // failure 3 → needs-user demoted to unknown
      assert.equal(softCalls(), 4)
      let confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'a demoted needs-user signal leaves the visible card untouched')
      assert.equal(confirms[0].id, firstId)
      assert.equal(h.notifications.length, notified, 'no duplicate notification while demoted')

      // Recovery: a fresh 304 replays the same signal; the same request is still digested (no re-pop).
      mode = 'waiting'
      h.advance(6000)
      await microtasks(160)
      assert.equal(softCalls(), 5, 'fast cadence continues while a confirmation card is on screen')
      confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1)
      assert.equal(confirms[0].id, firstId)
      assert.equal(h.notifications.length, notified)
    } finally { h.close() }
  })

  await astep('v2 streamed response: an oversized chunked body is cancelled and aborted at the byte limit without reading further or calling text()', async () => {
    const enc = new TextEncoder()
    const chunks = [
      enc.encode('{"holder":"waiting","ticket":"W-1","pad":"'),
      enc.encode('x'.repeat(700)),
      enc.encode('y'.repeat(700)),
      enc.encode('"}'),
    ]
    const track = { reads: 0, cancelled: 0, textCalls: 0, jsonCalls: 0 }
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/huge/state') === 0) return v2StreamRes(chunks, {}, track)
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      v2Register(h, {
        id: 'huge', endpoint: '/plugins/huge/state', maxBytes: 1024,
        classify(body) {
          if (body && body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      runComplete(h, 'A')
      await microtasks(300)
      assert.equal(track.reads, 3, 'reads only until the third chunk crosses maxBytes')
      assert.equal(track.cancelled, 1, 'reader is cancelled at the limit')
      assert.equal(track.textCalls, 0, 'res.text() is never used')
      assert.equal(track.jsonCalls, 0, 'res.json() is never used')
      const call = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/huge/state') === 0)[0]
      assert.ok(call && call.init.signal, 'request got an abort signal')
      assert.equal(call.init.signal.aborted, true, 'underlying request is aborted')
      assert.equal(h.ofType('confirm').length, 0, 'an oversized payload is never classified')
      assert.equal(h.ofType('done').length, 1, 'the adapter read fails open to unknown → completion announced')
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2 streamed response: a lying Content-Length cannot bypass the streaming byte bound, and invalid/over-limit Content-Length values are cancelled and aborted without a body read', async () => {
    const enc = new TextEncoder()
    const waitingPayload = '{"holder":"waiting","ticket":"W-1","pad":"' + 'x'.repeat(1500) + '"}'
    {
      const track = { reads: 0, cancelled: 0, textCalls: 0, jsonCalls: 0 }
      const fetchMock = v2Fetch(function (url) {
        if (url.indexOf('/plugins/lying/state') === 0) return v2StreamRes([enc.encode(waitingPayload)], { 'content-length': '10' }, track)
        return v2Res({ teams: [] })
      })
      const h = createHarness({ fakeTimers: true, fetch: fetchMock })
      try {
        v2Register(h, {
          id: 'lying', endpoint: '/plugins/lying/state', maxBytes: 1024,
          classify(body) {
            if (body && body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
            return { state: 'unknown' }
          },
        })
        h.addSession('A', { title: '会话甲' })
        runComplete(h, 'A')
        await microtasks(300)
        assert.equal(track.reads, 1, 'the oversized chunk is read once then rejected')
        assert.equal(track.cancelled, 1, 'stream cancelled although Content-Length claimed 10 bytes')
        assert.equal(track.textCalls, 0)
        assert.equal(track.jsonCalls, 0)
        const call = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/lying/state') === 0)[0]
        assert.ok(call && call.init.signal)
        assert.equal(call.init.signal.aborted, true)
        assert.equal(h.ofType('confirm').length, 0, 'never classified from an oversized streamed body')
        assert.equal(h.ofType('done').length, 1, 'fail-open to unknown')
      } finally { h.close() }
    }

    const invalidLengths = ['abc', '-1', '1.5', '1e3', '12, 12', '', '9'.repeat(20), '4096']
    for (const badLength of invalidLengths) {
      const track = { reads: 0, cancelled: 0, textCalls: 0, jsonCalls: 0 }
      const fetchMock = v2Fetch(function (url) {
        if (url.indexOf('/plugins/badlen/state') === 0) {
          return v2StreamRes([enc.encode('{"holder":"waiting","ticket":"W-1"}')], { 'content-length': badLength }, track)
        }
        return v2Res({ teams: [] })
      })
      const h = createHarness({ fakeTimers: true, fetch: fetchMock })
      try {
        v2Register(h, {
          id: 'badlen', endpoint: '/plugins/badlen/state', maxBytes: 1024,
          classify(body) {
            if (body && body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
            return { state: 'unknown' }
          },
        })
        h.addSession('A', { title: '会话甲' })
        runComplete(h, 'A')
        await microtasks(140)
        const label = 'Content-Length=' + JSON.stringify(badLength)
        assert.equal(track.reads, 0, label + ': body must not be read')
        assert.equal(track.cancelled, 1, label + ': the unread body is cancelled')
        assert.equal(track.textCalls, 0, label + ': no text()')
        assert.equal(track.jsonCalls, 0, label + ': no json()')
        const call = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/badlen/state') === 0)[0]
        assert.ok(call && call.init.signal, label + ': request got an abort signal')
        assert.equal(call.init.signal.aborted, true, label + ': the rejected response is aborted')
        assert.equal(h.ofType('confirm').length, 0, label + ': not classified')
        assert.equal(h.ofType('done').length, 1, label + ': fail-open to unknown')
      } finally { h.close() }
    }
  })

  await astep('v2 streamed response: multi-byte UTF-8 JSON split across small chunks decodes and classifies correctly', async () => {
    const payload = { holder: 'waiting', ticket: '工单-1', note: '请确认🚀' }
    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    const chunks = [bytes.slice(0, 1), bytes.slice(1, 5), bytes.slice(5, 14), bytes.slice(14, 31), bytes.slice(31)]
    const track = { reads: 0, cancelled: 0, textCalls: 0, jsonCalls: 0 }
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/chunked/state') === 0) return v2StreamRes(chunks, {}, track)
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      v2Register(h, {
        id: 'chunked', endpoint: '/plugins/chunked/state', maxBytes: 1024,
        classify(body) {
          if (!body || typeof body !== 'object') return { state: 'unknown' }
          if (body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket, title: '工单待确认', detail: body.note }
          if (body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(300)
      assert.equal(track.reads, chunks.length + 1, 'read every chunk then the done sentinel')
      assert.equal(track.cancelled, 0)
      assert.equal(track.textCalls, 0)
      assert.equal(track.jsonCalls, 0)
      const confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'chunked UTF-8 body classified')
      assert.equal(confirms[0].source, 'chunked')
      assert.equal(confirms[0].requestKey, '工单-1')
      assert.equal(confirms[0].heading, '工单待确认')
      assert.equal(confirms[0].detail, '请确认🚀')
      assert.equal(confirms[0].title, '会话甲')
      const call = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/chunked/state') === 0)[0]
      assert.equal(call.init.signal.aborted, false)
    } finally { h.close() }
  })

  await astep('v2 streamed response: a reader that stalls past timeoutMs is cancelled and aborted, then treated as unknown (fail-open)', async () => {
    const track = { reads: 0, cancelled: 0, textCalls: 0, jsonCalls: 0 }
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/stall/state') === 0) {
        return {
          ok: true,
          status: 200,
          headers: { get() { return null } },
          body: {
            getReader() {
              return {
                read() { track.reads += 1; return new Promise(function () {}) },
                cancel() { track.cancelled += 1; return Promise.resolve() },
              }
            },
          },
          text() { track.textCalls += 1; throw new Error('text() must not be called') },
          json() { track.jsonCalls += 1; throw new Error('json() must not be called') },
        }
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      v2Register(h, {
        id: 'stall', endpoint: '/plugins/stall/state', timeoutMs: 500, maxBytes: 1024,
        classify() { return { state: 'idle' } },
      })
      h.addSession('A', { title: '会话甲' })
      runComplete(h, 'A')
      await microtasks(80)
      assert.equal(track.reads, 1, 'reader waits for the first chunk')
      assert.equal(h.ofType('done').length, 0, 'completion is still pending while waiting for the adapter')
      const call = fetchMock.calls.filter((c) => c.url.indexOf('/plugins/stall/state') === 0)[0]
      assert.ok(call && call.init.signal)
      assert.equal(call.init.signal.aborted, false)
      h.advance(499)
      await microtasks(30)
      assert.equal(h.ofType('done').length, 0, 'not timed out before 500ms')
      assert.equal(track.cancelled, 0)
      h.advance(1)
      await microtasks(140)
      assert.equal(track.cancelled, 1, 'timeout cancels the pending reader')
      assert.equal(track.reads, 1, 'no further read is issued after cancellation')
      assert.equal(track.textCalls, 0)
      assert.equal(track.jsonCalls, 0)
      assert.equal(call.init.signal.aborted, true, 'timeout aborts the request')
      assert.equal(h.ofType('done').length, 1, 'a timed-out adapter is unknown → completion is fail-open')
      assert.equal(h.ofType('confirm').length, 0)
    } finally { h.close() }
  })

  await astep('v2.2/v2.3 adapter lifecycle: a folded adapter confirmation stays across conversation switches; after explicit 已读, unregistering clears digested state so re-registering the same id notifies the same requestKey again', async () => {
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/rebind/state') === 0) {
        if (init.headers && init.headers['If-None-Match'] === '"r-1"') return v2NotModified('"r-1"')
        return v2Res({ holder: 'waiting', ticket: 'R-1' }, { etag: '"r-1"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const calls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/rebind/state') === 0)
      const descriptor = {
        id: 'rebind', endpoint: '/plugins/rebind/state',
        classify(body) {
          if (body && body.holder === 'waiting') return { state: 'needs-user', requestKey: body.ticket }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      }
      let unregister = v2Register(h, descriptor)
      h.addSession('A', { title: '会话甲' })
      h.addSession('B', { title: '会话乙' })
      h.showSession('A')
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls().length, 1)
      assert.equal(h.ofType('confirm').length, 1)
      assert.equal(h.ofType('confirm')[0].requestKey, 'R-1')

      // Return to DSH folds the confirmation into its compact bar. It is not
      // dismissed and the signal stays announced.
      h.blurWindow()
      h.focusWindow()
      h.advance(250)
      await microtasks(30)
      assert.equal(h.ofType('confirm').length, 1, 'the confirmation remains folded on return')
      assert.equal(h.ofType('confirm')[0].collapsed, true)
      assert.equal(h.ofType('confirm')[0].leaving, false)

      // While the adapter stays registered its poller replays 304 for the same
      // generation; the replayed signal must keep the same single compact card.
      h.advance(1500)
      await microtasks(140)
      assert.ok(calls().length >= 2, 'the still-waiting adapter was polled again')
      assert.equal(calls()[1].init.headers['If-None-Match'], '"r-1"', 'validator was cached for this generation')
      assert.equal(h.ofType('confirm').length, 1, 'same key is neither duplicated nor removed while registered')
      assert.equal(h.ofType('confirm')[0].collapsed, true)

      // v0.2.3: switching into A does not remove its reminder; only an
      // explicit card action does. Its pending state stays.
      h.showSession('B')
      assert.equal(h.ofType('confirm').length, 1, 'switching to B leaves A\'s folded reminder alone')
      h.showSession('A')
      assert.equal(h.ofType('confirm').length, 1, 'switching into A keeps its folded reminder')
      assert.equal(h.ofType('confirm')[0].collapsed, true)
      const adapterRead = v2First(v2Root(h, h.ofType('confirm')[0]), (n) => v2HasClass(n, 'dtn-read'))
      assert.ok(adapterRead, 'folded adapter confirmation has a 已读 button')
      v2Click(adapterRead)
      assert.equal(h.ofType('confirm').length, 0, 'explicit 已读 removes the reminder')

      unregister()
      await microtasks(30)
      // Unregistering retires the adapter state. A fresh registration of the
      // same id is a new integration: the old digest/validator must not silence it.
      unregister = v2Register(h, descriptor)
      const before = calls().length
      h.advance(1500)
      await microtasks(160)
      const after = calls()
      assert.ok(after.length > before, 'the re-registered adapter probes the running session again')
      assert.equal(after[after.length - 1].init.headers, undefined, 'the old validator was cleared with the unregistered adapter')
      const confirms = h.ofType('confirm')
      assert.equal(confirms.length, 1, 'the same requestKey notifies again after unregister → re-register')
      assert.equal(confirms[0].source, 'rebind')
      assert.equal(confirms[0].requestKey, 'R-1')
      unregister()
    } finally { h.close() }
  })

  await astep('v2 polling failure: routine status publishes never shorten an active failure backoff', async () => {
    let mode = 'busy'
    const fetchMock = v2Fetch(function (url) {
      if (url.indexOf('/plugins/jitter/state') === 0) {
        if (mode === 'down') return { __throw: true }
        return v2Res({ holder: 'busy' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const calls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/jitter/state') === 0).length
      v2Register(h, {
        id: 'jitter', endpoint: '/plugins/jitter/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls(), 1, 'first poll sees busy')

      mode = 'down'
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls(), 2, 'first failure after the regular 1.5s interval')
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls(), 3, 'second failure after the 1.5s backoff')

      // A routine publish while the 3s backoff is running must not pull the
      // next probe forward to now + fast interval.
      h.setStatus('A', { running: true })
      await microtasks(30)
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls(), 3, 'status publish did not shorten the 3s backoff back to 1.5s')
      h.advance(1500)
      await microtasks(160)
      assert.equal(calls(), 4, 'third failure runs only after the full 3s backoff')

      // The next backoff is 6s; another publish must not shorten it either.
      h.setStatus('A', { running: true })
      await microtasks(30)
      h.advance(1500)
      await microtasks(140)
      assert.equal(calls(), 4, 'status publish did not shorten the 6s backoff')
      h.advance(4500)
      await microtasks(160)
      assert.equal(calls(), 5, 'fourth failure runs only after the full 6s backoff')
      assert.equal(h.ofType('done').length, 0, 'a running turn never emits a completion from polling failures')
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2 observation generation (R7): an in-flight poll carrying an older idle 200 cannot overwrite a newer gate busy; a fresh busy keeps the completion queued and a later fresh idle delivers it once', async () => {
    let server = 'idle'
    let holdPoll = false
    let heldPoll = null
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/race200/state') === 0) {
        const inm = init.headers && init.headers['If-None-Match']
        if (holdPoll && inm && heldPoll === null) {
          return new Promise(function (resolve) {
            // This response describes the backend as it was when the poll was
            // issued (idle, tag race200-idle); it is released after the gate
            // has already seen a newer busy.
            heldPoll = function () { resolve(v2Res({ holder: 'idle' }, { etag: '"race200-idle"' })) }
          })
        }
        if (server === 'busy') return v2Res({ holder: 'busy' }, { etag: '"race200-busy"' })
        return v2Res({ holder: 'idle' }, { etag: '"race200-idle"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const raceCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/race200/state') === 0)
      v2Register(h, {
        id: 'race200', endpoint: '/plugins/race200/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 1, 'first poll reads busy adapter unconditionally')
      assert.equal(raceCalls()[0].init.headers, undefined)
      assert.equal(h.ofType('done').length, 0)

      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 2)
      assert.equal(raceCalls()[1].init.headers['If-None-Match'], '"race200-idle"', 'second poll sends the idle validator')

      holdPoll = true
      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 3)
      assert.equal(raceCalls()[2].init.headers['If-None-Match'], '"race200-idle"')
      assert.equal(typeof heldPoll, 'function', 'third (conditional) poll is held in flight')

      // The turn ends and the gate's fresh, unconditional read sees busy while
      // the older poll is still in flight. busyDone must be queued, not announced.
      server = 'busy'
      runComplete(h, 'A')
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'busy gate defers the completion')
      assert.equal(h.ofType('error').length, 0)
      assert.equal(raceCalls().length, 4, 'gate issued one additional read besides the in-flight poll')

      // Release the stale idle 200 response. Before R7 this stale idle answer
      // overwrote busy and flushed busyDone immediately, producing a premature
      // done reminder while the adapter was in fact still busy.
      holdPoll = false
      const release = heldPoll
      heldPoll = null
      release()
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'stale in-flight idle 200 must not release the deferred completion')
      assert.equal(h.ofType('error').length, 0)

      // The stale answer retired its validator, so the next poll is fresh and
      // unconditional. The backend is still busy: busyDone stays queued.
      const beforeFreshBusy = raceCalls().length
      h.advance(1500)
      await microtasks(160)
      assert.equal(raceCalls().length, beforeFreshBusy + 1, 'next poll runs after the regular fast interval')
      assert.equal(raceCalls()[raceCalls().length - 1].init.headers, undefined, 'stale poll did not leave its validator behind')
      assert.equal(h.ofType('done').length, 0, 'a fresh busy observation still defers the completion')
      assert.equal(h.ofType('error').length, 0)

      // Only when the backend really becomes idle does the queued completion
      // go out, exactly once.
      server = 'idle'
      h.advance(1500)
      await microtasks(160)
      const dones = h.ofType('done')
      assert.equal(dones.length, 1, 'fresh idle after busy delivers the deferred completion once')
      assert.equal(dones[0].sessionId, 'A')
      assert.equal(dones[0].title, '会话甲')
      assert.equal(h.ofType('error').length, 0)

      h.advance(12000)
      await microtasks(160)
      assert.equal(h.ofType('done').length, 1, 'later idle polls never duplicate the completion')
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2 observation generation (R7): an in-flight poll replaying an older idle 304 cannot overwrite a newer gate busy; its validator is retired and fresh busy then idle behaves correctly', async () => {
    let server = 'idle'
    let holdPoll = false
    let heldPoll = null
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/race304/state') === 0) {
        const inm = init.headers && init.headers['If-None-Match']
        if (holdPoll && inm === '"race304-idle"' && heldPoll === null) {
          return new Promise(function (resolve) {
            // Old 304: the server answered "still idle" before the turn ended.
            heldPoll = function () { resolve(v2NotModified('"race304-idle"')) }
          })
        }
        if (server === 'busy') return v2Res({ holder: 'busy' }, { etag: '"race304-busy"' })
        if (inm === '"race304-idle"') return v2NotModified('"race304-idle"')
        return v2Res({ holder: 'idle' }, { etag: '"race304-idle"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const raceCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/race304/state') === 0)
      v2Register(h, {
        id: 'race304', endpoint: '/plugins/race304/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 1, 'first poll loads the idle representation and its validator')
      assert.equal(raceCalls()[0].init.headers, undefined)

      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 2, 'second poll starts')
      assert.equal(raceCalls()[1].init.headers['If-None-Match'], '"race304-idle"')
      assert.equal(h.ofType('confirm').length, 0)
      assert.equal(h.ofType('done').length, 0)

      holdPoll = true
      h.advance(1500)
      await microtasks(140)
      assert.equal(raceCalls().length, 3, 'third poll is issued conditionally and held')
      assert.equal(typeof heldPoll, 'function', 'conditional poll is in flight')

      server = 'busy'
      runComplete(h, 'A')
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'busy gate queues the completion')
      assert.equal(h.ofType('error').length, 0)
      assert.equal(raceCalls().length, 4, 'gate added its fresh unconditional read')

      holdPoll = false
      const release = heldPoll
      heldPoll = null
      release() // 304 replaying the cached idle signal from before the gate
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'stale idle 304 must not release the deferred completion')
      assert.equal(h.ofType('error').length, 0)

      const beforeFreshBusy = raceCalls().length
      h.advance(1500)
      await microtasks(160)
      assert.equal(raceCalls().length, beforeFreshBusy + 1)
      assert.equal(raceCalls()[raceCalls().length - 1].init.headers, undefined, 'stale 304 retired the cached validator')
      assert.equal(h.ofType('done').length, 0, 'fresh busy keeps the completion deferred')
      assert.equal(h.ofType('error').length, 0)

      server = 'idle'
      h.advance(1500)
      await microtasks(160)
      const dones = h.ofType('done')
      assert.equal(dones.length, 1, 'fresh idle delivers the queued completion once')
      assert.equal(dones[0].sessionId, 'A')
      assert.equal(dones[0].title, '会话甲')
      assert.equal(h.ofType('error').length, 0)

      h.advance(12000)
      await microtasks(160)
      assert.equal(h.ofType('done').length, 1, 'no duplicate completion after later polls')
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2 observation generation (R7): a gate read that captured old busy but returns after a newer poll idle must not roll back idle or leave the completion stuck', async () => {
    let server = 'busy'
    let holdGate = false
    let heldGate = null
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/reverse/state') === 0) {
        const inm = init.headers && init.headers['If-None-Match']
        if (!inm && holdGate && heldGate === null) {
          return new Promise(function (resolve) {
            // Unconditional gate GET captured busy before the backend went idle.
            heldGate = function () { resolve(v2Res({ holder: 'busy' }, { etag: '"reverse-busy"' })) }
          })
        }
        if (server === 'busy') return v2Res({ holder: 'busy' }, { etag: '"reverse-busy"' })
        return v2Res({ holder: 'idle' }, { etag: '"reverse-idle"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      v2Register(h, {
        id: 'reverse', endpoint: '/plugins/reverse/state',
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setStatus('A', { running: true })
      h.advance(1500)
      await microtasks(140)
      assert.equal(h.ofType('done').length, 0)

      // Turn ends while the adapter is busy. Hold the gate's unconditional GET
      // (which captured busy) in flight.
      holdGate = true
      runComplete(h, 'A')
      await microtasks(160)
      assert.equal(typeof heldGate, 'function', 'gate read is held in flight')
      assert.equal(h.ofType('done').length, 0, 'no decision before the gate answers')
      assert.equal(h.ofType('error').length, 0)

      // Backend goes idle while the gate is still pending. The scheduled poll
      // observes the newer idle first.
      server = 'idle'
      h.advance(1500)
      await microtasks(160)
      assert.equal(h.ofType('done').length, 0, 'the pending gate is still undecided')
      assert.equal(h.ofType('error').length, 0)

      // Release the old busy gate answer. It must notice that the poll already
      // observed idle and must not re-apply busy / queue busyDone.
      holdGate = false
      const release = heldGate
      heldGate = null
      release()
      await microtasks(200)
      const dones = h.ofType('done')
      assert.equal(dones.length, 1, 'newer idle is trusted and the completion is announced once')
      assert.equal(dones[0].sessionId, 'A')
      assert.equal(dones[0].title, '会话甲')
      assert.equal(h.ofType('error').length, 0)

      // Subsequent idle polls must not re-announce or resurrect the deferred state.
      h.advance(12000)
      await microtasks(160)
      assert.equal(h.ofType('done').length, 1, 'no duplicate completion after the stale gate answer')
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2 observation generation (R7): a stale baseline busy answer cannot overwrite a newer idle observation or restart polling', async () => {
    let server = 'busy'
    let holdBaseline = true
    let heldBaseline = null
    const fetchMock = v2Fetch(function (url, init) {
      if (url.indexOf('/plugins/baselinestale/state') === 0) {
        const inm = init.headers && init.headers['If-None-Match']
        if (holdBaseline && !inm && heldBaseline === null) {
          return new Promise(function (resolve) {
            // Baseline read captured busy while the engine was reconnecting.
            heldBaseline = function () { resolve(v2Res({ holder: 'busy' }, { etag: '"baselinestale-busy"' })) }
          })
        }
        if (server === 'busy') return v2Res({ holder: 'busy' }, { etag: '"baselinestale-busy"' })
        return v2Res({ holder: 'idle' }, { etag: '"baselinestale-idle"' })
      }
      return v2Res({ teams: [] })
    })
    const h = createHarness({ fakeTimers: true, fetch: fetchMock })
    try {
      const adapterCalls = () => fetchMock.calls.filter((c) => c.url.indexOf('/plugins/baselinestale/state') === 0)
      v2Register(h, {
        id: 'baselinestale', endpoint: '/plugins/baselinestale/state',
        // The baseline read is deliberately held across several poll ticks;
        // keep it alive long enough to actually release a stale busy answer.
        timeoutMs: 10000,
        classify(body) {
          if (body && body.holder === 'busy') return { state: 'busy' }
          if (body && body.holder === 'idle') return { state: 'idle' }
          return { state: 'unknown' }
        },
      })
      h.addSession('A', { title: '会话甲' })
      h.setReady(false)
      h.setReady(true)
      await microtasks(120)
      assert.equal(adapterCalls().length, 1, 'baseline probe issued once')
      assert.equal(typeof heldBaseline, 'function', 'baseline read is held in flight')

      // While the baseline read is pending the backend is idle. A newer
      // observation comes from the regular running-session poll.
      server = 'idle'
      h.setStatus('A', { running: true })
      await microtasks(40)
      h.advance(1500)
      await microtasks(160)
      assert.equal(adapterCalls().length, 2, 'running-session poll read the newer idle state')
      assert.equal(adapterCalls()[1].init.headers, undefined)

      // End running without a reading/completion frame. The latest adapter
      // state is idle, so there is nothing left to watch.
      h.setStatus('A', { running: false })
      await microtasks(80)
      assert.equal(h.ofType('done').length, 0)
      assert.equal(h.ofType('error').length, 0)
      // Let any already-scheduled poll (fast -> discovery transition) settle
      // before releasing the baseline answer, so the only possible cause of a
      // later request is the stale baseline busy itself.
      h.advance(2000)
      await microtasks(160)

      // Release the baseline's stale busy answer. It must be ignored (the
      // epoch moved when the poll applied idle) and must not mark the session
      // busy/recent or restart fast polling.
      holdBaseline = false
      const release = heldBaseline
      heldBaseline = null
      release()
      await microtasks(160)
      const callsAfterRelease = adapterCalls().length
      h.advance(5000)
      await microtasks(160)
      assert.equal(adapterCalls().length, callsAfterRelease, 'stale baseline busy did not restart polling')
      assert.equal(h.ofType('confirm').length, 0)
      assert.equal(h.ofType('done').length, 0)
      assert.equal(h.ofType('error').length, 0)
    } finally { h.close() }
  })

  await astep('v2.2/v2.3 return: a pointerdown arriving before focus after DSH restored another view folds the card; later status republishes and conversation switches never remove it', async () => {
    const h = createHarness({ fakeTimers: true })
    try {
      h.addSession('A', { title: '会话甲' })
      h.addSession('B', { title: '会话乙' })
      h.showSession('B')
      runComplete(h, 'A')
      assert.equal(h.ofType('done').length, 1)
      h.blurWindow()
      // While DSH is unfocused (still visible), the host restores A as its
      // mainView. That is not the user switching conversations.
      h.showSession('A')
      h.advance(500)
      assert.equal(h.toasts().length, 1, 'host restoring A while away keeps the card')
      assert.equal(h.toasts()[0].collapsed, false, 'nothing folds until the user returns')
      // A click inside the background window may arrive before its focus event.
      const outside = { closest: () => null }
      h.listenerCounts().doc.dispatch('pointerdown', { type: 'pointerdown', target: outside })
      assert.equal(h.toasts().length, 1, 'pointerdown folds; it does not remove')
      assert.ok(h.toasts().every((t) => t.collapsed === true && t.leaving === false))
      assert.equal(h.pendingTimers(), 0)
      h.focusWindow()
      assert.equal(h.ofType('done').length, 1, 'focus itself keeps the folded card')
      // Any status/reading republish after the return must compare against A,
      // not against the B that was active before leaving DSH.
      h.setStatus('A', { running: false })
      h.advance(500)
      assert.equal(h.toasts().length, 1, 'post-focus republish must not dismiss the restored conversation card')
      assert.equal(h.toasts()[0].collapsed, true)
      assert.equal(h.ofType('done').length, 1)
      // v0.2.3: switching away and back into A also never removes its card.
      h.showSession('B')
      assert.equal(h.toasts().length, 1, 'switching away keeps A folded card')
      h.showSession('A')
      assert.equal(h.toasts().length, 1, 'a focused switch into A keeps its card')
      assert.equal(h.toasts()[0].collapsed, true)
      assert.equal(h.toasts()[0].leaving, false)
      h.advance(5000)
      assert.equal(h.toasts().length, 1, 'repeated publishes and switches keep the reminder')
      // Only an explicit card action removes it.
      const doneRead = v2First(v2Root(h, h.toasts()[0]), (n) => v2HasClass(n, 'dtn-read'))
      assert.ok(doneRead)
      v2Click(doneRead)
      assert.equal(h.toasts().length, 0, 'explicit 已读 removes the reminder')
    } finally { h.close() }
  })

  // <<< V2 TESTS END
  console.log(results.join('\n'))
  if (failedCount > 0) {
    console.error('\n' + failedCount + ' engine scenario(s) FAILED.')
    process.exitCode = 1
  } else {
    console.log('\nAll ' + results.length + ' engine scenarios passed.')
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
