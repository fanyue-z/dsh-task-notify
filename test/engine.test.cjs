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
    addEventListener() {},
    removeEventListener() {},
    focus() {},
  }
  const documentMock = {
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({}),
  }
  const ReactMock = {
    createElement(type, props, ...children) {
      return { type, props: Object.assign({}, props || {}, { children }) }
    },
    useState(initial) { return [initial, () => {}] },
    useEffect() {},
  }

  const sandbox = {
    window: windowMock,
    document: documentMock,
    navigator: { language: 'zh-CN' },
    localStorage: {
      store: {},
      getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null },
      setItem(k, v) { this.store[k] = String(v) },
    },
    Notification: NotificationMock,
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    AbortController,
  }
  if (typeof options.fetch === 'function') sandbox.fetch = options.fetch
  if (typeof options.now === 'function') sandbox.Date = { now: options.now }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-task-notify/lib/client.js' })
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

  return {
    addSession, setStatus, setReading, setReady, toasts, ofType, notifications,
    reading, close, slots, opened, statusSnapshot: () => statusMap,
    notificationClass: NotificationMock,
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
    results.push('FAIL ' + name + ' :: ' + err.message)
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
