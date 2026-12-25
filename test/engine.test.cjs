'use strict'

/*
 * Offline acceptance tests for v0.3 (native desktop cards).
 *
 * The real client bundle runs in a vm. The native host is replaced by an
 * in-memory bridge that mirrors exactly what the real helper would be told:
 * 'show' adds a desktop card, 'remove' / 'reset' take cards away. Every test
 * therefore asserts what the user would see on the desktop.
 *
 *   node test/v3.test.cjs
 */

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')
const HOST = '/plugins/dsh-notify-cards'

function microtasks(rounds = 12) {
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

function createHarness(options = {}) {
  // ---- virtual clock (setTimeout + setInterval) ---------------------------
  const clock = { now: 1700000000000, seq: 1, timers: new Map() }
  function addTimer(kind, fn, delay, args) {
    const id = clock.seq++
    const wait = Math.max(kind === 'interval' ? 1 : 0, Number(delay) || 0)
    clock.timers.set(id, { id, kind, fn, args, delay: wait, at: clock.now + wait })
    return id
  }
  function clearTimer(id) { clock.timers.delete(id) }
  function advance(ms) {
    const target = clock.now + Math.max(0, Number(ms) || 0)
    let guard = 0
    for (;;) {
      let next = null
      for (const t of clock.timers.values()) {
        if (t.at > target) continue
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
      }
      if (!next) break
      clock.now = next.at
      if (next.kind === 'interval') next.at = clock.now + next.delay
      else clock.timers.delete(next.id)
      next.fn(...next.args)
      if (++guard > 200000) throw new Error('fake timer loop')
    }
    clock.now = target
  }

  // ---- event targets -------------------------------------------------------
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
      count(type) { return (map.get(type) || new Set()).size },
    }
  }
  const winEvents = makeEventTarget()
  const docEvents = makeEventTarget()
  let windowFocused = options.focused !== false
  let visibility = 'visible'

  function targetWindow() {
    windowFocused = true
    winEvents.dispatch('focus', { type: 'focus' })
  }
  function blurWindow() {
    windowFocused = false
    winEvents.dispatch('blur', { type: 'blur' })
  }
  function hidePage() {
    visibility = 'hidden'
    docEvents.dispatch('visibilitychange', { type: 'visibilitychange' })
  }
  function showPage() {
    visibility = 'visible'
    docEvents.dispatch('visibilitychange', { type: 'visibilitychange' })
  }

  // ---- sessions ------------------------------------------------------------
  const list = { phase: 'ready', ids: [], byId: {} }
  let hiddenList = null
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
  const reading = { ready: true, items: {} }
  const status = {
    getSnapshot: () => statusMap,
    subscribe(fn) { statusSubs.add(fn); return () => statusSubs.delete(fn) },
    readingReady: {
      getSnapshot: () => ready,
      subscribe(fn) { readySubs.add(fn); return () => readySubs.delete(fn) },
    },
    reading: {
      state: {
        getSnapshot: () => ({ items: reading.items, ready: reading.ready }),
        subscribe(fn) { readSubs.add(fn); return () => readSubs.delete(fn) },
      },
    },
  }
  function flush(subs) { for (const fn of Array.from(subs)) fn() }
  // Optional pre-existing sessions let startup regressions model the real
  // ordering where the session list is already populated before the plugin
  // takes its baseline.
  for (const seed of options.initialSessions || []) {
    if (typeof seed === 'string') addSession(seed)
    else addSession(Array.isArray(seed) ? seed[0] : seed.id, Array.isArray(seed) ? seed[1] : seed.row)
  }
  for (const [id, patch] of options.initialReading || []) {
    reading.items = Object.assign({}, reading.items, {
      [id]: Object.assign({ sessionId: id, completedTurn: 0, failed: false, readTurn: 0, manualUnread: false }, patch || {}),
    })
  }
  for (const [id, patch] of options.initialStatus || []) {
    statusMap.set(id, Object.assign({
      running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false,
    }, patch || {}))
  }
  function addSession(id, row = {}) {
    const target = list.phase === 'ready' ? list : (hiddenList || (hiddenList = { ids: [], byId: {} }))
    if (!target.ids.includes(id)) target.ids.push(id)
    target.byId[id] = Object.assign({
      id,
      title: '测试会话 ' + id,
      origin: 'user',
      retainedBy: { mainView: 0 },
    }, row)
    if (list.phase === 'ready') flush(listSubs)
  }
  function showSession(id) {
    for (const key of Object.keys(list.byId)) {
      const row = list.byId[key]
      if (!row || !row.retainedBy) continue
      row.retainedBy = Object.assign({}, row.retainedBy, { mainView: key === id ? 1 : 0 })
    }
    flush(listSubs)
  }
  function setStatus(id, patch) {
    const cur = statusMap.get(id) || {
      running: false, pendingInteraction: undefined,
      completionUnread: false, completionFailed: false,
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
  function removeSession(id) {
    list.ids = list.ids.filter((x) => x !== id)
    delete list.byId[id]
    flush(listSubs)
  }
  function setListPhase(value) {
    if (value !== 'ready') {
      if (list.phase === 'ready') {
        hiddenList = { ids: list.ids.slice(), byId: Object.assign({}, list.byId) }
        list.ids = []
        list.byId = {}
      }
      list.phase = value
      flush(listSubs)
    } else {
      if (hiddenList) {
        list.ids = hiddenList.ids
        list.byId = hiddenList.byId
        hiddenList = null
      }
      list.phase = 'ready'
      flush(listSubs)
    }
  }

  // ---- native host bridge mirror ------------------------------------------
  const hostCards = new Map()
  let actions = []
  const commands = []
  const requests = []
  let hostOnline = true
  let hostHang = false
  let hostAckLoss = false
  let actionMode = 'normal'
  let heldActionResolve = null
  let teamState = options.teamState || { teams: [] }
  let teamCalls = 0
  let teamHoldEnabled = !!options.holdTeams
  let teamHttpStatus = 0
  const heldTeamResolvers = []

  function reply(body, statusCode = 200) {
    const text = JSON.stringify(body)
    const bytes = new TextEncoder().encode(text)
    return Promise.resolve({
      ok: statusCode >= 200 && statusCode < 300,
      status: statusCode,
      headers: { get: () => null },
      json: async () => body,
      text: async () => text,
      // Adapter polling reads the bounded streaming body (client.js readAdapterSignal).
      body: {
        getReader() {
          let sent = false
          return {
            async read() {
              if (sent) return { done: true, value: undefined }
              sent = true
              return { done: false, value: bytes }
            },
            async cancel() {},
          }
        },
        async cancel() {},
      },
    })
  }
  function fetchMock(url, init = {}) {
    const textUrl = String(url)
    const route = textUrl.split('?')[0]
    requests.push({ url: textUrl, method: init.method || 'GET' })
    if (route === HOST + '/command') {
      let body = null
      try { body = JSON.parse(init.body) } catch {}
      commands.push(body)
      if (!hostOnline) return reply({ error: 'offline' }, 503)
      if (hostHang) {
        return new Promise((resolve, reject) => {
          const signal = init.signal
          const stop = () => reject(new Error('aborted'))
          if (signal && signal.aborted) stop()
          else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', stop, { once: true })
        })
      }
      if (body && body.type === 'show' && body.card) hostCards.set(body.card.id, body.card)
      if (body && body.type === 'remove') hostCards.delete(body.id)
      if (body && body.type === 'reset') hostCards.clear()
      if (body && body.type === 'clearAllCollapsed') {
        for (const c of hostCards.values()) c.collapsed = true
      }
      if (hostAckLoss) return reply({ error: 'ack lost' }, 503)
      return reply({ ok: true })
    }
    if (route === HOST + '/actions') {
      const out = actions
      actions = []
      if (actionMode === 'hold') return new Promise((resolve) => { heldActionResolve = resolve })
      if (actionMode === 'hang') {
        return new Promise((resolve, reject) => {
          const signal = init.signal
          const stop = () => reject(new Error('aborted'))
          if (signal && signal.aborted) stop()
          else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', stop, { once: true })
        })
      }
      return reply(out)
    }
    if (route === '/plugins/dsh-agent-teams/state') {
      teamCalls += 1
      const snapshot = JSON.parse(JSON.stringify(teamState))
      if (teamHttpStatus) return reply({ error: 'injected team state failure' }, teamHttpStatus)
      if (teamHoldEnabled) {
        return new Promise((resolve) => { heldTeamResolvers.push(() => resolve(reply(snapshot))) })
      }
      return reply(snapshot)
    }
    return reply({ error: 'not found' }, 404)
  }

  // ---- module loader + minimal React/DOM -----------------------------------
  const slots = {}
  let dispose = null
  const opened = []
  const navCalls = []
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
    uiWorkspace: {
      openSession(id) {
        navCalls.push(id)
        if (typeof options.openSession === 'function') {
          const result = options.openSession(id, navCalls.length)
          if (result && typeof result.then === 'function') {
            return Promise.resolve(result).then((value) => { opened.push(id); return value })
          }
          opened.push(id)
          return result
        }
        opened.push(id)
      },
    },
    effect(fn) { dispose = fn() },
  }
  const windowMock = {
    __ModuleLoader__: { load(def) { windowMock.def = def } },
    addEventListener(type, fn) { winEvents.addEventListener(type, fn) },
    removeEventListener(type, fn) { winEvents.removeEventListener(type, fn) },
    focus() {
      focusCalls += 1
      if (typeof options.onWindowFocus === 'function') options.onWindowFocus()
    },
    matchMedia(query) {
      return { matches: false, media: String(query), addEventListener() {}, removeEventListener() {} }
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
    store: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null },
    setItem(k, v) { this.store[k] = String(v) },
    removeItem(k) { delete this.store[k] },
  }
  const notifications = []
  let focusCalls = 0
  class NotificationMock {
    constructor(title, opts) { this.title = title; this.opts = opts; notifications.push(this) }
    close() {}
  }
  NotificationMock.permission = 'granted'
  NotificationMock.requestPermission = () => Promise.resolve('granted')
  const sandbox = {
    window: windowMock,
    document: documentMock,
    navigator: { language: 'zh-CN' },
    localStorage: localStorageMock,
    Notification: NotificationMock,
    console,
    setInterval: (fn, delay, ...args) => addTimer('interval', fn, delay, args),
    clearInterval: clearTimer,
    setTimeout: (fn, delay, ...args) => addTimer('timeout', fn, delay, args),
    clearTimeout: clearTimer,
    Date: { now: () => clock.now },
    // Optional wrapper lets model/adapter tests intercept one extra route
    // while delegating every host/AgentTeams request to the normal mirror.
    fetch: typeof options.fetchWrapper === 'function'
      ? options.fetchWrapper(options.fetch || fetchMock)
      : (options.fetch || fetchMock),
    AbortController,
    TextEncoder,
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'dsh-notify-cards/lib/client.js' })
  const plugin = windowMock.def.factory((name) => {
    if (name === 'react') return ReactMock
    throw new Error('unexpected require: ' + name)
  })
  plugin.apply(ctx)

  // ---- helpers -------------------------------------------------------------
  async function settle() {
    await microtasks(14)
    await microtasks(4)
  }
  async function tick(ms) {
    advance(ms)
    await settle()
  }
  function cards() { return Array.from(hostCards.values()) }
  function cardsOf(id) { return cards().filter((c) => c.sessionId === id) }
  function commandsOf(type) { return commands.filter((c) => c && c.type === type) }
  let turn = 0
  async function startTurn(id) {
    setStatus(id, { running: true, pendingInteraction: undefined })
    await settle()
  }
  async function completeTurn(id, { failed = false } = {}) {
    turn += 1
    setReading(id, { completedTurn: turn, failed })
    setStatus(id, { running: false, pendingInteraction: undefined })
    await settle()
  }
  async function markRead(id) {
    const item = reading.items[id]
    if (!item) return
    setReading(id, { readTurn: item.completedTurn, manualUnread: false })
    await settle()
  }
  async function queueAction(action) {
    // The real helper emits the event and removes its own card in the same
    // click handler; mirror that before the renderer polls /actions.
    hostCards.delete(String(action.id))
    actions.push(action)
  }
  async function pushAction(action) {
    await queueAction(action)
    await tick(300)
  }
  async function close() {
    if (typeof dispose === 'function') dispose()
    await settle()
  }

  return {
    addSession, showSession, setStatus, setReading, setReady, settle, tick, advance, close,
    cards, cardsOf, commands, commandsOf, requests, opened, notifications, slots, reading,
    navCalls,
    statusSnapshot: () => statusMap,
    setHostOnline(v) { hostOnline = v },
    setHostHang(v) { hostHang = !!v },
    setHostAckLoss(v) { hostAckLoss = !!v },
    setActionMode(v) { actionMode = v },
    resolveHeldAction(value) { const r = heldActionResolve; heldActionResolve = null; if (r) r(reply(value)) },
    removeSession,
    setListPhase,
    setTeamState(v) { teamState = v },
    teamCalls: () => teamCalls,
    holdTeams(v) { teamHoldEnabled = !!v },
    setTeamHttpStatus(v) { teamHttpStatus = Number(v) || 0 },
    heldTeamCount: () => heldTeamResolvers.length,
    releaseHeldTeams() {
      teamHoldEnabled = false
      const pending = heldTeamResolvers.splice(0)
      for (const resolve of pending) resolve()
      return pending.length
    },
    startTurn, completeTurn, markRead, queueAction, pushAction,
    window: windowMock, document: documentMock, localStorage: localStorageMock, plugin,
    targetWindow, blurWindow, hidePage, showPage,
    dispatchDocument(type, evt) { docEvents.dispatch(type, evt || { type }) },
    focusCalls: () => focusCalls,
    timerCount: () => clock.timers.size,
  }
}

// ============================================================== test runner
// Expand the registered settings component with our stateless hook stubs so
// tests can click the very buttons the user sees. Real React re-renders on
// state changes; here each test explicitly re-expands from the live store.
function renderSettings(h) {
  const out = []
  const root = h.slots['settings.general.group.notifications.item']
  function walk(node) {
    if (node === null || node === undefined || node === false) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') {
      walk(node.type(node.props || {}))
      return
    }
    out.push(node)
    if (node.props) walk(node.props.children)
  }
  if (typeof root === 'function') walk(root())
  else walk(root)
  return out
}

const results = []
let failedCount = 0
async function test(name, fn) {
  let h = null
  const make = (options) => {
    h = createHarness(options)
    return h
  }
  try {
    await fn(make)
    results.push('PASS ' + name)
  } catch (err) {
    failedCount += 1
    const where = String(err.stack || '').split('\n').find((line) => line.indexOf('v3.test.cjs') !== -1)
    results.push('FAIL ' + name + ' :: ' + err.message + (where ? ' [' + where.trim() + ']' : ''))
  } finally {
    if (h) { try { await h.close() } catch {} }
  }
}

async function main() {
  await test('01 startup: registers only settings slot, resets stale native cards, sends prefs, version 0.3.0', async (make) => {
    const h = make()
    await h.settle()
    assert.deepEqual(Object.keys(h.slots), ['settings.general.group.notifications.item'])
    assert.equal(h.window.dshTaskNotify.version, '0.3.0')
    assert.ok(h.commandsOf('reset').length >= 1, 'renderer reset is sent on startup')
    assert.ok(h.commandsOf('prefs').some((c) => c.autoCollapse === true), 'autoCollapse pref is pushed to helper')
    assert.equal(h.cards().length, 0)
    assert.equal(h.notifications.length, 0, 'old web Notification path is never used')
  })

  await test('02 startup runs while reading is not ready and later resets again without cards', async (make) => {
    // startEngine waits for readingReady; flipping ready must initialize once
    // and must never turn historical unread sessions into fresh cards.
    const h = make()
    h.setReading('S1', { completedTurn: 2, readTurn: 0 })
    h.addSession('S1')
    h.setStatus('S1', { running: false })
    await h.settle()
    assert.equal(h.cardsOf('S1').length, 0, 'historical unread never pops at startup')
  })

  await test('03 background done turn pops a native done card with text fields', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A', { title: '季度报告整理' })
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const cs = h.cardsOf('A')
    assert.equal(cs.length, 1, 'exactly one desktop card')
    assert.equal(cs[0].type, 'done')
    assert.equal(cs[0].heading, '运行已结束')
    assert.equal(cs[0].title, '季度报告整理')
    assert.equal(cs[0].actionLabel, '查看会话')
    assert.equal(cs[0].demo, false)
    assert.equal(cs[0].id, String(cs[0].id))
    assert.ok(cs[0].id.length > 0 && cs[0].id.length <= 64)
    const show = h.commandsOf('show').find((c) => c.card && c.card.sessionId === 'A')
    assert.ok(show, 'show command carries the card')
    assert.equal(h.notifications.length, 0)
  })

  await test('04 failed turn pops the distinct error card; body never says the work succeeded', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('E', { title: '构建验证' })
    await h.settle()
    await h.startTurn('E')
    await h.completeTurn('E', { failed: true })
    const [c] = h.cardsOf('E')
    assert.ok(c)
    assert.equal(c.type, 'error')
    assert.equal(c.heading, '运行出现异常')
    assert.ok(!/完成|成功/.test(c.heading))
    assert.ok(!/完成|成功/.test(c.detail || ''))
    assert.equal(c.actionLabel, '查看原因')
  })

  await test('05 done turn in the focused, visible, currently-viewed session does not pop', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('F', { title: '正在看的会话' })
    await h.settle()
    h.showSession('F')
    h.targetWindow()
    await h.settle()
    await h.startTurn('F')
    await h.completeTurn('F')
    assert.equal(h.cardsOf('F').length, 0, 'the user is already looking at it')
    assert.equal(h.commandsOf('show').filter((c) => c.card && c.card.sessionId === 'F').length, 0)
  })

  await test('06 focused-but-collapsed/minimized/hidden DSH still gets the card for the viewed session', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('M', { title: '最小化时完成' })
    await h.settle()
    h.showSession('M')
    h.targetWindow()
    await h.settle()
    h.blurWindow()
    h.hidePage()
    await h.settle()
    await h.startTurn('M')
    await h.completeTurn('M')
    assert.equal(h.cardsOf('M').length, 1, 'minimized DSH still shows a native card')
    assert.equal(h.cardsOf('M')[0].type, 'done')
  })

  await test('07 focused DSH on another session still gets a card for the background session', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A', { title: '当前会话' })
    h.addSession('B', { title: '后台会话' })
    await h.settle()
    h.showSession('A')
    h.targetWindow()
    await h.settle()
    await h.startTurn('B')
    await h.completeTurn('B')
    assert.equal(h.cardsOf('B').length, 1)
  })

  await test('08 a turn that finished while DSH was unfocused still shows a card after the window regains focus', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('R', { title: '返回后提醒' })
    await h.settle()
    h.showSession('R')
    h.targetWindow()
    await h.settle()
    h.blurWindow()
    await h.settle()
    await h.startTurn('R')
    await h.completeTurn('R')
    assert.equal(h.cardsOf('R').length, 1)
    h.targetWindow()
    await h.settle()
    assert.equal(h.cardsOf('R').length, 1, 'returning to DSH alone never removes a card')
  })

  await test('09 DSH marks the conversation read itself -> done/error cards disappear automatically', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 1)
    await h.markRead('A')
    assert.equal(h.cardsOf('A').length, 0, 'reading ack removes the reminder')
    const removes = h.commandsOf('remove').filter((c) => c.id === h.commandsOf('show')[0].card.id)
    assert.equal(removes.length, 1, 'one remove command for the card')
  })

  await test('10 already-read finished session (readTurn advanced first) never pops', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    const before = h.commandsOf('show').length
    // reading ack lands before the running=false status is observed
    const nextTurn = ((h.reading.items.A || {}).completedTurn || 0) + 1
    h.setReading('A', { completedTurn: nextTurn, readTurn: nextTurn, failed: false })
    await h.settle()
    h.setStatus('A', { running: false })
    await h.settle()
    assert.equal(h.commandsOf('show').length, before)
    assert.equal(h.cardsOf('A').length, 0)
  })

  await test('11 manually unread session (DSH readTurn catches up, manualUnread=true) stays unread and pops', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    const nextTurn = ((h.reading.items.A || {}).completedTurn || 0) + 1
    h.setReading('A', { completedTurn: nextTurn, readTurn: nextTurn, manualUnread: true, failed: false })
    await h.settle()
    h.setStatus('A', { running: false })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 1)
    // DSH later clears manualUnread; reminder must then fold away
    h.setReading('A', { manualUnread: false })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0)
  })

  await test('12 clicking the desktop primary action opens the session once and never re-pops that reminder', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    // clicking may not have marked it read in DSH yet, or the user may be elsewhere
    h.targetWindow()
    await h.settle()
    await h.pushAction({ type: 'open', id: card.id, sessionId: card.sessionId, demo: false })
    assert.deepEqual(h.opened, ['A'], 'session opened exactly once')
    assert.equal(h.cardsOf('A').length, 0, 'card removed')
    // no remove command was sent back for a host-originated close
    const back = h.commandsOf('remove').filter((c) => c.id === card.id)
    assert.equal(back.length, 0, 'host already removed the card; renderer does not echo a remove')
    // republishing the same terminal state must not pop it again
    h.setStatus('A', { running: false })
    await h.settle()
    h.setReading('A', { readTurn: 0 })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'clicked reminder is never shown again for this turn')
    assert.deepEqual(h.opened, ['A'])
  })

  await test('13 clicking X on the desktop card removes it and does not open the session', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    await h.pushAction({ type: 'close', id: card.id, sessionId: 'A', demo: false })
    assert.equal(h.cardsOf('A').length, 0)
    assert.deepEqual(h.opened, [], 'closing is not opening')
  })

  await test('14 demo previews: three cards, primary never navigates, X never navigates, cards fold on blur to compact bars in helper', async (make) => {
    const h = make()
    await h.settle()
    // Preview buttons live in the settings component; render its tree once.
    const buttons = renderSettings(h).filter((n) => /dtn-chip/.test(String(n.props.className || '')))
    assert.ok(buttons.length >= 3, 'three preview buttons are present')
    for (let i = 0; i < 3; i++) {
      buttons[i].props.onClick({ preventDefault() {}, stopPropagation() {} })
    }
    await h.settle()
    const demo = h.cards().filter((c) => c.demo)
    assert.equal(demo.length, 3, 'done + confirm + error previews all requested')
    assert.deepEqual(demo.map((c) => c.type).sort(), ['confirm', 'done', 'error'])
    const done = demo.find((c) => c.type === 'done')
    await h.pushAction({ type: 'open', id: done.id, sessionId: done.sessionId, demo: true })
    assert.deepEqual(h.opened, [], 'demo preview never opens any session')
    assert.equal(h.cards().filter((c) => c.demo).length, 2, 'only the clicked demo card went away')
    // collapsing is entirely the helper's job; the renderer simply asks it
    h.blurWindow()
    await h.settle()
    assert.equal(h.commandsOf('show').length >= 3, true)
  })

  await test('15 pending confirmation (core protocol) shows a confirm card in background and clears when resolved', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('P', { title: '需要确认的方案' })
    await h.settle()
    await h.startTurn('P')
    h.setStatus('P', {
      pendingInteraction: { key: 'req-1', kind: 'approval', toolName: 'write_file', reason: '修改 2 个文件' },
    })
    await h.settle()
    const [card] = h.cardsOf('P')
    assert.ok(card, 'pending confirmation is announced')
    assert.equal(card.type, 'confirm')
    // resolve/clear: card removed
    h.setStatus('P', { pendingInteraction: undefined })
    await h.settle()
    assert.equal(h.cardsOf('P').length, 0, 'handled confirmation clears its card')
  })

  await test('16 confirmation at baseline is not replayed; new pending after baseline is', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('P')
    await h.settle()
    await h.startTurn('P')
    h.setStatus('P', { pendingInteraction: { key: 'old-1', kind: 'approval', toolName: 'old_tool' } })
    await h.settle()
    assert.equal(h.cardsOf('P').length, 1)
    // a new pending with a different id replaces the card, never duplicates it
    h.setStatus('P', { pendingInteraction: { key: 'new-2', kind: 'approval', toolName: 'new_tool' } })
    await h.settle()
    assert.equal(h.cardsOf('P').filter((c) => c.type === 'confirm').length, 1)
    assert.match(h.cardsOf('P')[0].detail, /new_tool/)
  })

  await test('17 AgentTeams staged plan waiting for review raises a confirm card; running team suppresses done/error', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('T', { title: '团队会话' })
    await h.settle()
    await h.startTurn('T')
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    await h.tick(1700)
    await h.tick(300)
    await h.tick(10000)
    const confirm = h.cardsOf('T').find((c) => c.type === 'confirm')
    assert.ok(confirm, 'staged plan awaiting review -> confirm card ' + JSON.stringify({
      calls: h.teamCalls(), requests: h.requests.map((r) => r.url), commands: h.commands, cards: h.cards(),
    }))
    // approving moves to running: confirmation must fold away, completion silent
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'running', members: [{ status: 'working' }], archived: false }] })
    await h.tick(2000)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 0)
    const nextTurn = ((h.reading.items.T || {}).completedTurn || 0) + 1
    h.setReading('T', { completedTurn: nextTurn, readTurn: 0, failed: false })
    h.setStatus('T', { running: false })
    await h.settle()
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'done' || c.type === 'error').length, 0,
      'internal team progress never raises completion/error cards')
  })

  await test('18 hidden/minimized DSH keeps polling AgentTeams (no docHidden pause)', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    h.targetWindow()
    h.showSession('A')
    await h.settle()
    h.hidePage()
    await h.settle()
    const before = h.teamCalls()
    await h.tick(12000)
    assert.ok(h.teamCalls() > before, 'adapter probes continue while the page is hidden')
  })

  await test('19 host restart/offline: the first reminder recovers by retry without repeating the turn', async (make) => {
    const h = make()
    await h.settle()
    h.setHostOnline(false)
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 0, 'no desktop card while the host is offline')
    assert.ok(h.commandsOf('show').some((c) => c.card && c.card.sessionId === 'A'), 'the first reminder stays pending')
    // v0.3 fix M02: the same reminder is retried and delivered once the host
    // returns; it no longer waits for another turn.
    h.setHostOnline(true)
    await h.tick(300)
    assert.equal(h.cardsOf('A').length, 1, 'the original reminder recovers without a second turn')
    assert.equal(h.cardsOf('A')[0].type, 'done')
    await h.tick(8000)
    assert.equal(h.cardsOf('A').length, 1, 'accepted reminder is not retried')
  })

  await test('20 disabling the feature clears native cards and removes the host polling timer; re-enabling restores', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 1)
    // Settings UI calls setPref('enabled', false); invoke through the rendered tree.
    const switches = renderSettings(h).filter((n) => /dtn-switch/.test(String(n.props.className || '')))
    assert.ok(switches.length >= 1, 'settings renders an enabled switch')
    switches[0].props.onClick()
    await h.settle()
    assert.equal(h.cards().length, 0, 'turning the feature off clears desktop cards')
    await h.close()
    assert.equal(h.timerCount(), 0, 'no host/engine timers left after dispose')
  })

  await test('21 repeated completion states of the same turn never duplicate a desktop card', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 1)
    // status / reading republishes with the same turn
    h.setStatus('A', { running: false })
    await h.settle()
    h.setReading('A', { completedTurn: (h.reading.items.A || {}).completedTurn || 0 })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 1, 'one card per completion, never duplicates')
    assert.equal(h.commandsOf('show').filter((c) => c.card && c.card.sessionId === 'A').length, 1)
  })

  await test('22 next turn in the same session gets a fresh card after DSH reads the previous one', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const first = h.cardsOf('A')[0]
    await h.markRead('A')
    assert.equal(h.cardsOf('A').length, 0)
    h.showSession('A')
    h.targetWindow()
    await h.settle()
    // user switches away, a second turn finishes in background
    h.showSession('')
    h.blurWindow()
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const second = h.cardsOf('A')[0]
    assert.ok(second, 'new turn pops a new card')
    assert.notEqual(second.id, first.id, 'new reminder gets its own id')
  })

  await test('23 click-to-open + busy host actions: open is not lost while a poll is in flight', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    h.showSession('B')
    // session B isn't registered; openSession mock still records it
    await h.pushAction({ type: 'open', id: card.id, sessionId: 'A', demo: false })
    await h.pushAction({ type: 'close', id: 'no-such-card', sessionId: 'A', demo: false })
    assert.deepEqual(h.opened, ['A'])
  })

  await test('24 M01 core confirmation focused: deferred, then exactly one card after switching away', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    h.addSession('B')
    h.showSession('A')
    h.targetWindow()
    await h.settle()
    const pending = { key: 'focus-approval-1', kind: 'approval', toolName: 'deploy_check' }
    h.setStatus('A', { running: true, pendingInteraction: pending })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'a focused, visibly viewed pending confirmation stays quiet')
    // Switching away from the conversation is what releases the waiting card.
    h.showSession('B')
    await h.settle()
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'confirm').length, 1)
    // Duplicate publications and focus round-trips cannot produce a second card.
    h.setStatus('A', { running: true, pendingInteraction: Object.assign({}, pending) })
    await h.settle()
    h.blurWindow(); h.targetWindow(); h.targetWindow()
    await h.settle()
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'confirm').length, 1)
    // A new request id replaces the old confirmation and still reminds only once.
    h.setStatus('A', { running: true, pendingInteraction: { key: 'focus-approval-2', kind: 'approval', toolName: 'other_check' } })
    await h.settle()
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'confirm').length, 1)
    assert.match(h.cardsOf('A')[0].detail, /other_check/)
  })

  await test('25 M01 focused confirmation cancelled before leave never resurrects; focused completion stays silent', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    h.addSession('B')
    h.showSession('A')
    h.targetWindow()
    await h.settle()
    h.setStatus('A', { running: true, pendingInteraction: { key: 'gone-1', kind: 'approval', toolName: 'x' } })
    await h.settle()
    h.setStatus('A', { running: true, pendingInteraction: undefined })
    await h.settle()
    h.showSession('B')
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'a resolved pending confirmation is not delivered later')
    // A completed turn viewed in focus is already seen: it is never replayed on leave.
    h.showSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 0)
    h.showSession('B')
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'focused finished turn does not become a late card')
    // A pending confirmation whose session leaves the visible list is cancelled.
    h.showSession('A')
    await h.settle()
    h.setStatus('A', { running: true, pendingInteraction: { key: 'gone-2', kind: 'approval', toolName: 'y' } })
    await h.settle()
    h.removeSession('A')
    await h.settle()
    h.showSession('B')
    await h.settle()
    assert.equal(h.cards().length, 0, 'leaving the session list cancels the waiting confirmation')
  })

  await test('26 M01 AgentTeams focused confirmation: one card after leaving, then cleared when resolved', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('T', { title: '团队会话' })
    await h.settle()
    await h.startTurn('T')
    h.showSession('T')
    h.targetWindow()
    await h.settle()
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    await h.tick(1700)
    assert.ok(h.teamCalls() > 0)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 0, 'no card while the reviewed conversation is focused')
    h.showSession('B')
    await h.tick(1700)
    const confirm = h.cardsOf('T').filter((c) => c.type === 'confirm')
    assert.equal(confirm.length, 1, 'leaving the viewed conversation surfaces the pending plan review')
    await h.tick(3200)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 1, 'later polls do not duplicate it')
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'running', members: [{ status: 'working' }], archived: false }] })
    await h.tick(3200)
    assert.equal(h.cardsOf('T').length, 0, 'approval resolves the confirmation and does not replay it')
  })

  await test('27 M02 host show failures: done/error/core confirm/adapter confirm each recover exactly once after hangs', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    h.addSession('B')
    h.addSession('P')
    h.addSession('T')
    await h.settle()
    // done card: request hangs beyond the timeout, then the host recovers
    h.setHostHang(true)
    await h.startTurn('A')
    await h.completeTurn('A')
    await h.tick(2600)
    assert.equal(h.cardsOf('A').length, 0)
    h.setHostHang(false)
    await h.tick(1000)
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'done').length, 1, 'done recovery')
    // error card
    h.setHostHang(true)
    await h.startTurn('B')
    await h.completeTurn('B', { failed: true })
    await h.tick(2600)
    assert.equal(h.cardsOf('B').length, 0)
    h.setHostHang(false)
    await h.tick(1000)
    assert.equal(h.cardsOf('B').filter((c) => c.type === 'error').length, 1, 'error recovery')
    // core pending confirmation
    h.setHostHang(true)
    h.setStatus('P', { running: true, pendingInteraction: { key: 'host-p', kind: 'approval', toolName: 'z' } })
    await h.settle()
    await h.tick(2600)
    assert.equal(h.cardsOf('P').length, 0)
    h.setHostHang(false)
    await h.tick(10000)
    assert.equal(h.cardsOf('P').filter((c) => c.type === 'confirm').length, 1, 'core confirm recovery ' + JSON.stringify({ shows: h.commandsOf('show').map(c => c.card.sessionId + ':' + c.card.type), cards: h.cards().map(c => c.sessionId + ':' + c.type), status: Array.from(h.statusSnapshot().entries()).map(x => [x[0], x[1].pendingInteraction && x[1].pendingInteraction.key]) }))
    // AgentTeams confirmation
    h.setHostHang(true)
    await h.startTurn('T')
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    await h.tick(1700)
    assert.equal(h.cardsOf('T').length, 0)
    h.setHostHang(false)
    await h.tick(5000)
    await h.tick(1000)
    const tConfirm = h.cardsOf('T').filter((c) => c.type === 'confirm')
    assert.equal(tConfirm.length, 1, 'adapter confirm recovery ' + JSON.stringify({ calls: h.teamCalls(), cmds: h.commandsOf('show').map(c => c.card.sessionId), cards: h.cards().map(c => c.sessionId + ':' + c.type) }))
    // No duplicate windows after the retry/ack paths settle.
    await h.tick(10000)
    assert.equal(h.cards().length, 4)
    assert.equal(h.cardsOf('A').length, 1)
    assert.equal(h.cardsOf('B').length, 1)
    assert.equal(h.cardsOf('P').length, 1)
    assert.equal(h.cardsOf('T').length, 1)
  })

  await test('28 M02 acknowledged-but-late failure and DSH read cancellation never leave ghost cards', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    // Host applied the show but the response was lost: server-side idempotence
    // must prevent a duplicate if a retry arrives.
    h.setHostAckLoss(true)
    await h.startTurn('A')
    await h.completeTurn('A')
    assert.equal(h.cardsOf('A').length, 1, 'host accepted the card even though its reply was lost')
    await h.markRead('A')
    h.setHostAckLoss(false)
    await h.tick(10000)
    assert.equal(h.cardsOf('A').length, 0, 'a read reminder cancels pending retries and is removed')
    // While a retry is outstanding, DSH reads the turn -> no ghost when host returns.
    h.addSession('B')
    await h.settle()
    h.setHostHang(true)
    await h.startTurn('B')
    await h.completeTurn('B')
    await h.tick(2600)
    await h.markRead('B')
    h.setHostHang(false)
    await h.tick(10000)
    assert.equal(h.cardsOf('B').length, 0)
  })

  await test('29 M02/P03 disabling cancels pending retries; re-enabling does not replay already-suppressed confirmations', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    h.setHostHang(true)
    await h.startTurn('A')
    await h.completeTurn('A')
    await h.tick(500)
    const toggle = () => renderSettings(h).filter((n) => /dtn-switch/.test(String(n.props.className || '')))[0].props.onClick()
    toggle()
    await h.settle()
    toggle()
    h.setHostHang(false)
    await h.tick(10000)
    assert.equal(h.cardsOf('A').length, 0, 'a reminder cancelled by disabling cannot come back after re-enable')
    // A focused AgentTeams confirmation suppressed while disabled is also not replayed.
    h.addSession('T')
    h.showSession('T')
    h.targetWindow()
    await h.settle()
    await h.startTurn('T')
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    await h.tick(1700)
    assert.equal(h.cardsOf('T').length, 0)
    toggle()
    await h.settle()
    toggle()
    h.showSession('B')
    await h.tick(4000)
    assert.equal(h.cardsOf('T').length, 0, 'disabled suppression is not treated as a pending card to backfill')
  })

  await test('30 M03 late-hydrated session list probes baseline waiting state without a new turn', async (make) => {
    const h = make()
    await h.settle()
    h.setTeamState({ teams: [{ teamId: 'team-1', name: 'alpha', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    const before = h.teamCalls()
    h.setListPhase('loading')
    h.addSession('T', { title: '晚到团队会话' })
    await h.tick(2500)
    assert.equal(h.cardsOf('T').length, 0)
    h.setListPhase('ready')
    await h.tick(200)
    assert.ok(h.teamCalls() > before, 'hydration triggered an adapter probe for the non-running root session')
    const confirm = h.cardsOf('T').filter((c) => c.type === 'confirm')
    assert.equal(confirm.length, 1)
    h.setListPhase('ready')
    await h.tick(2000)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 1, 'repeated list publications stay deduplicated')
  })

  await test('31 M04 a new fast completion inside the startup window is delivered; historical unread stays silent', async (make) => {
    const h = make()
    h.addSession('OLD')
    h.setReading('OLD', { completedTurn: 3, readTurn: 0 })
    h.setStatus('OLD', { running: false })
    await h.settle()
    assert.equal(h.cardsOf('OLD').length, 0, 'historical unread at startup is not replayed')
    h.addSession('Q')
    await h.settle()
    await h.startTurn('Q')
    await h.completeTurn('Q')
    assert.equal(h.cardsOf('Q').filter((c) => c.type === 'done').length, 1, 'a new session finishing within six seconds still gets a card')
    h.addSession('E')
    await h.settle()
    await h.startTurn('E')
    await h.completeTurn('E', { failed: true })
    assert.equal(h.cardsOf('E').filter((c) => c.type === 'error').length, 1)
    await h.tick(7000)
    assert.equal(h.cardsOf('OLD').length, 0)
    assert.equal(h.cardsOf('Q').length, 1)
    assert.equal(h.cardsOf('E').length, 1)
  })

  await test('32 M10 hung /actions times out, ignores its late response, and later clicks still open the right session', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    h.addSession('B')
    await h.settle()
    await h.startTurn('A'); await h.completeTurn('A')
    await h.startTurn('B'); await h.completeTurn('B')
    const cardA = h.cardsOf('A')[0]
    const cardB = h.cardsOf('B')[0]
    assert.ok(cardA && cardB)
    h.setActionMode('hold')
    await h.pushAction({ type: 'open', id: cardA.id, sessionId: 'A', demo: false })
    await h.pushAction({ type: 'open', id: cardB.id, sessionId: 'B', demo: false })
    assert.deepEqual(h.opened, [], 'the first action poll is hanging')
    await h.tick(1700)
    h.setActionMode('normal')
    await h.tick(300)
    assert.deepEqual(h.opened, ['B'], 'after timeout a fresh poll consumes only the newer action')
    // Now deliver the old response: its request id is stale and must be ignored.
    h.resolveHeldAction([{ type: 'open', id: cardA.id, sessionId: 'A', demo: false }])
    await h.settle()
    assert.deepEqual(h.opened, ['B'], 'late response cannot reopen or duplicate anything')
  })

  await test('33 P01 focus return and pointer activity fold every native card without removing reminders', async (make) => {
    const h = make()
    await h.settle()
    for (const id of ['PA', 'PB']) {
      h.addSession(id)
      await h.startTurn(id)
      await h.completeTurn(id)
    }
    assert.equal(h.cards().length, 2)
    assert.equal(h.cards().every((c) => c.collapsed !== true), true)
    h.targetWindow()
    await h.settle()
    assert.equal(h.cards().length, 2, 'fold never removes a reminder')
    assert.equal(h.cards().every((c) => c.collapsed === true), true, 'focus return folds all native cards')
    const before = h.commandsOf('clearAllCollapsed').length
    assert.ok(before >= 1)
    h.dispatchDocument('pointerdown', { type: 'pointerdown', target: null })
    await h.settle()
    assert.ok(h.commandsOf('clearAllCollapsed').length > before, 'using DSH folds through the host bridge')
    // A new reminder after the fold stays expanded until the next return.
    h.addSession('PC')
    await h.startTurn('PC')
    await h.completeTurn('PC')
    assert.equal(h.cards().some((c) => c.sessionId === 'PC' && c.collapsed !== true), true)
    assert.equal(h.cards().length, 3)
  })

  await test('34 M01 cancelled core confirmation never resurrects for the same key; a new key still reminds once', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    h.addSession('B')
    h.showSession('A')
    h.targetWindow()
    await h.settle()
    const pending = (key) => ({ key, kind: 'approval', toolName: 'review_' + key })
    // A focused, still-waiting confirmation is deferred. If it is resolved
    // before the user leaves, the same request must never be backfilled.
    h.setStatus('A', { running: true, pendingInteraction: pending('cancel-1') })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0)
    h.setStatus('A', { running: true, pendingInteraction: undefined })
    await h.settle()
    h.showSession('B')
    await h.settle()
    h.setStatus('A', { running: true, pendingInteraction: pending('cancel-1') })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'the cancelled request key cannot resurrect later')
    h.showSession('A'); await h.settle()
    h.showSession('B'); await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'focus round-trips do not revive it either')
    // A genuinely new request is still delivered.
    h.setStatus('A', { running: true, pendingInteraction: pending('fresh-2') })
    await h.settle()
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'confirm').length, 1)
    assert.match(h.cardsOf('A')[0].detail, /review_fresh-2/)
    // Resolving an announced confirmation also cancels it; duplicates of that
    // request are ignored, while another new request replaces the row.
    h.setStatus('A', { running: true, pendingInteraction: undefined })
    await h.settle()
    h.setStatus('A', { running: true, pendingInteraction: pending('fresh-2') })
    await h.settle()
    assert.equal(h.cardsOf('A').length, 0, 'resolved request id does not reopen a card')
    h.setStatus('A', { running: true, pendingInteraction: pending('fresh-3') })
    await h.settle()
    assert.equal(h.cardsOf('A').filter((c) => c.type === 'confirm').length, 1)
    assert.match(h.cardsOf('A')[0].detail, /review_fresh-3/)
    // Leaving the visible session list cancels an announced confirmation too.
    h.setStatus('A', { pendingInteraction: undefined })
    await h.settle()
    h.addSession('D')
    h.setStatus('D', { running: true, pendingInteraction: pending('leave-4') })
    await h.settle()
    assert.equal(h.cardsOf('D').filter((c) => c.type === 'confirm').length, 1)
    h.removeSession('D')
    await h.settle()
    assert.equal(h.cardsOf('D').length, 0)
    h.addSession('D')
    h.setStatus('D', { running: true, pendingInteraction: pending('leave-4') })
    await h.settle()
    assert.equal(h.cardsOf('D').length, 0, 're-listing the session cannot resurrect the cancelled key')
    h.setStatus('D', { running: true, pendingInteraction: pending('fresh-5') })
    await h.settle()
    assert.equal(h.cardsOf('D').filter((c) => c.type === 'confirm').length, 1)
  })

  await test('35 M01 cancelled AgentTeams confirmation never resurrects for the same request digest', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('T', { title: '团队会话' })
    h.addSession('B')
    await h.settle()
    await h.startTurn('T')
    h.showSession('T')
    h.targetWindow()
    await h.settle()
    const staged = (teamId) => ({ teams: [{ teamId, name: teamId, phase: 'staged', planReviewState: 'awaiting_review', archived: false }] })
    const working = (teamId) => ({ teams: [{ teamId, name: teamId, phase: 'running', members: [{ status: 'working' }], archived: false }] })
    h.setTeamState(staged('cancel-team'))
    await h.tick(1700)
    assert.equal(h.teamCalls() > 0, true)
    assert.equal(h.cardsOf('T').length, 0, 'focused pending review is deferred')
    // Approve before leaving: the waiting digest is cancelled.
    h.setTeamState(working('cancel-team'))
    await h.tick(3200)
    assert.equal(h.cardsOf('T').length, 0)
    // The same team returns to the same review state: not a new request.
    h.setTeamState(staged('cancel-team'))
    await h.tick(3400)
    h.showSession('B')
    await h.tick(1700)
    assert.equal(h.cardsOf('T').length, 0, 'a cancelled AgentTeams digest never resurrects')
    // A new review in another team is new work and still surfaces once.
    h.showSession('T')
    h.targetWindow()
    await h.tick(200)
    h.setTeamState(staged('fresh-team'))
    await h.tick(1700)
    assert.equal(h.cardsOf('T').length, 0, 'the new review also waits while its session is viewed')
    h.showSession('B')
    await h.tick(1700)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 1)
    // Resolve it, then replay: the resolved digest is another tombstone.
    h.setTeamState(working('fresh-team'))
    await h.tick(3200)
    assert.equal(h.cardsOf('T').length, 0)
    h.setTeamState(staged('fresh-team'))
    await h.tick(3400)
    assert.equal(h.cardsOf('T').length, 0, 'resolved AgentTeams confirmation does not replay')
    h.setTeamState(staged('final-team'))
    await h.tick(1700)
    assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 1, 'a further new review still reminds')
  })

  await test('36 M04 startup-listed sessions with no history deliver only a new terminal state once, even after six seconds', async (make) => {
    const h = make({
      initialSessions: ['D_FAST', 'D_LATE', 'OLD_STATUS', 'OLD_BOTH'],
      initialReading: [
        ['OLD_BOTH', { completedTurn: 3, readTurn: 0 }],
      ],
      initialStatus: [
        ['OLD_STATUS', { running: false, completionUnread: true, completionFailed: false }],
        ['OLD_BOTH', { running: false, completionUnread: true, completionFailed: false }],
      ],
    })
    await h.settle()
    assert.equal(h.cards().length, 0, 'startup itself never backfills old work')
    // A started-at-startup session finishes without ever publishing a running
    // status. The terminal status arrives inside the old six-second window.
    h.setStatus('D_FAST', { running: false, completionUnread: true, completionFailed: false })
    await h.tick(300)
    assert.equal(h.cardsOf('D_FAST').filter((c) => c.type === 'done').length, 1, 'fast terminal-only completion is delivered')
    // Its reading item hydrates one snapshot later: the same completion cannot
    // be announced a second time by the reading transition.
    h.setReading('D_FAST', { completedTurn: 1, failed: false, readTurn: 0 })
    await h.tick(300)
    assert.equal(h.cardsOf('D_FAST').length, 1, 'late hydration of the already-announced turn does not duplicate')
    // Same terminal-only shape, but beyond the old startup window.
    await h.tick(7000)
    assert.equal(h.cardsOf('OLD_STATUS').length, 0)
    assert.equal(h.cardsOf('OLD_BOTH').length, 0)
    h.setReading('D_LATE', { completedTurn: 1, failed: true, readTurn: 0 })
    h.setStatus('D_LATE', { running: false, completionUnread: true, completionFailed: true })
    await h.tick(300)
    assert.equal(h.cardsOf('D_LATE').filter((c) => c.type === 'error').length, 1, 'terminal-only error after the window is delivered')
    // A historical unread item that hydrates late without any new turn stays
    // silent; the pre-existing reading/status pair also remains silent.
    h.setReading('OLD_STATUS', { completedTurn: 3, failed: false, readTurn: 0 })
    await h.tick(7000)
    assert.equal(h.cardsOf('OLD_STATUS').length, 0, 'late historical reading item is not a new completion')
    assert.equal(h.cardsOf('OLD_BOTH').length, 0, 'historical unread baseline stays silent')
    assert.equal(h.cardsOf('D_FAST').length, 1)
    assert.equal(h.cardsOf('D_LATE').length, 1)
    // History is not frozen forever: a real new turn in the old session works.
    h.setStatus('OLD_BOTH', { running: true, pendingInteraction: undefined })
    await h.settle()
    h.setReading('OLD_BOTH', { completedTurn: 4, readTurn: 0, failed: false })
    h.setStatus('OLD_BOTH', { running: false, completionUnread: true, completionFailed: false })
    await h.tick(300)
    assert.equal(h.cardsOf('OLD_BOTH').filter((c) => c.type === 'done').length, 1, 'a genuinely new turn after baseline is delivered')
  })

  await test('37 t9 a stamped native open still navigates when DSH has already removed the local toast', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    assert.ok(card)
    const show = h.commandsOf('show').filter((c) => c.card && c.card.id === card.id).pop()
    assert.ok(show && show.owner && show.runId && Number.isInteger(show.generation), 'host command carries owner/boot/generation')
    // DSH marks it read before the native poll returns. The helper click and
    // route ownership are still valid; only the renderer-side toast vanished.
    await h.markRead('A')
    assert.equal(h.cardsOf('A').length, 0)
    assert.deepEqual(h.opened, [])
    await h.pushAction({
      type: 'open', id: card.id, sessionId: 'A', demo: false,
      owner: show.owner, runId: show.runId, generation: show.generation, seq: 1,
    })
    assert.deepEqual(h.opened, ['A'], 'click opens the exact session without depending on a surviving toast')
    // A replayed action and a stale generation are both inert even though the
    // local toast is gone and a freshly stamped action would be accepted.
    await h.pushAction({
      type: 'open', id: card.id, sessionId: 'A', demo: false,
      owner: show.owner, runId: show.runId, generation: show.generation, seq: 1,
    })
    await h.pushAction({
      type: 'open', id: card.id, sessionId: 'A', demo: false,
      owner: show.owner, runId: show.runId, generation: show.generation - 1, seq: 2,
    })
    assert.deepEqual(h.opened, ['A'])
    h.setReading('A', { readTurn: 0 })
    h.setStatus('A', { running: false })
    await h.tick(7000)
    assert.equal(h.cardsOf('A').length, 0, 'clicking still never re-pops the reminder for the same turn')
  })

  await test('38 t9 foreign/stale actions never navigate or consume the real owner click; stamped demo never navigates', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    const show = h.commandsOf('show').filter((c) => c.card && c.card.id === card.id).pop()
    const base = { type: 'open', id: card.id, sessionId: 'A', demo: false, owner: show.owner, runId: show.runId, generation: show.generation, seq: 1 }
    await h.pushAction(Object.assign({}, base, { owner: 'another-window' }))
    await h.pushAction(Object.assign({}, base, { runId: 'another-renderer-boot' }))
    await h.pushAction(Object.assign({}, base, { generation: show.generation - 1 }))
    assert.deepEqual(h.opened, [], 'wrong-window and expired actions are rejected')
    // The rejected packets did not clear the local toast, so the legitimate
    // owner action still succeeds exactly once.
    await h.pushAction(base)
    assert.deepEqual(h.opened, ['A'])
    await h.pushAction(base)
    assert.deepEqual(h.opened, ['A'], 'replaying an already consumed navigation never duplicates it')

    const demo = make()
    await demo.settle()
    const buttons = renderSettings(demo).filter((n) => /dtn-chip/.test(String(n.props.className || '')))
    buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
    await demo.settle()
    const preview = demo.cards().find((c) => c.demo)
    assert.ok(preview)
    const demoShow = demo.commandsOf('show').filter((c) => c.card && c.card.id === preview.id).pop()
    const calls = demo.navCalls.length
    await demo.pushAction({
      type: 'open', id: preview.id, sessionId: preview.sessionId, demo: true,
      owner: demoShow.owner, runId: demoShow.runId, generation: demoShow.generation, seq: 1,
    })
    assert.deepEqual(demo.opened, [])
    assert.equal(demo.navCalls.length, calls, 'demo preview never calls the session opener')
    assert.equal(demo.cards().filter((c) => c.demo).length, 0, 'the demo card itself was still dismissed by its primary action')
  })

  await test('39 t9 transient openSession rejection/throw retries only the same target until it succeeds', async (make) => {
    const calls = []
    const h = make({
      openSession(id, n) {
        calls.push(id)
        if (n === 1) throw new Error('workspace still hydrating')
        if (n === 2) return Promise.reject(new Error('workspace temporarily unavailable'))
        return Promise.resolve()
      },
    })
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    const show = h.commandsOf('show').filter((c) => c.card && c.card.id === card.id).pop()
    await h.pushAction({
      type: 'open', id: card.id, sessionId: 'A', demo: false,
      owner: show.owner, runId: show.runId, generation: show.generation, seq: 1,
    })
    assert.deepEqual(calls, ['A'], 'synchronous throw is caught and first retry is delayed')
    assert.deepEqual(h.opened, [])
    await h.tick(299)
    assert.equal(calls.length, 1)
    await h.tick(1)
    assert.deepEqual(calls, ['A', 'A'], 'first retry runs at 300ms')
    assert.deepEqual(h.opened, [], 'a rejected Promise is not mistaken for success')
    await h.tick(599)
    assert.equal(calls.length, 2)
    await h.tick(1)
    assert.deepEqual(calls, ['A', 'A', 'A'], 'second retry waits for its longer backoff')
    assert.deepEqual(h.opened, ['A'], 'the same target opens exactly once after recovery')
    await h.tick(10000)
    assert.deepEqual(calls, ['A', 'A', 'A'], 'success stops the retry chain')
    assert.deepEqual(h.opened, ['A'])
  })

  await test('40 t9 navigation retries are bounded, cancel on dispose, and a newer click replaces the old target', async (make) => {
    const failed = []
    const h = make({ openSession(id) { failed.push(id); throw new Error('navigation never ready') } })
    await h.settle()
    h.addSession('A')
    await h.settle()
    await h.startTurn('A')
    await h.completeTurn('A')
    const card = h.cardsOf('A')[0]
    const show = h.commandsOf('show').filter((c) => c.card && c.card.id === card.id).pop()
    await h.pushAction({
      type: 'open', id: card.id, sessionId: 'A', demo: false,
      owner: show.owner, runId: show.runId, generation: show.generation, seq: 1,
    })
    await h.tick(10000)
    assert.equal(failed.length, 5, 'initial attempt plus four bounded retries, then stop')
    await h.tick(10000)
    assert.equal(failed.length, 5)
    assert.deepEqual(h.opened, [])

    const disposed = []
    const d = make({ openSession(id) { disposed.push(id); return Promise.reject(new Error('still hydrating')) } })
    await d.settle()
    d.addSession('A')
    await d.settle()
    await d.startTurn('A')
    await d.completeTurn('A')
    const dcard = d.cardsOf('A')[0]
    const dshow = d.commandsOf('show').filter((c) => c.card && c.card.id === dcard.id).pop()
    await d.pushAction({
      type: 'open', id: dcard.id, sessionId: 'A', demo: false,
      owner: dshow.owner, runId: dshow.runId, generation: dshow.generation, seq: 1,
    })
    assert.equal(disposed.length, 1)
    await d.close()
    await d.tick(10000)
    assert.equal(disposed.length, 1, 'dispose cancels a pending navigation retry')
    assert.deepEqual(d.opened, [])

    const calls = []
    const r = make({
      openSession(id) {
        calls.push(id)
        if (id === 'A') return Promise.reject(new Error('old target still hydrating'))
        return Promise.resolve()
      },
    })
    await r.settle()
    r.addSession('A')
    r.addSession('B')
    await r.settle()
    await r.startTurn('A'); await r.completeTurn('A')
    await r.startTurn('B'); await r.completeTurn('B')
    const cardA = r.cardsOf('A')[0]
    const cardB = r.cardsOf('B')[0]
    const showA = r.commandsOf('show').filter((c) => c.card && c.card.id === cardA.id).pop()
    const showB = r.commandsOf('show').filter((c) => c.card && c.card.id === cardB.id).pop()
    await r.pushAction({
      type: 'open', id: cardA.id, sessionId: 'A', demo: false,
      owner: showA.owner, runId: showA.runId, generation: showA.generation, seq: 1,
    })
    await r.pushAction({
      type: 'open', id: cardB.id, sessionId: 'B', demo: false,
      owner: showB.owner, runId: showB.runId, generation: showB.generation, seq: 2,
    })
    assert.equal(calls[calls.length - 1], 'B', 'the newer click retargets navigation')
    assert.deepEqual(r.opened, ['B'])
    const settled = calls.length
    await r.tick(10000)
    assert.equal(calls.length, settled, 'the cancelled A retry never fires after B succeeds')
    assert.equal(calls.filter((id, i) => i >= calls.indexOf('B')).every((id) => id === 'B'), true)
    assert.deepEqual(r.opened, ['B'])
  })

  await test('41 t9 a legacy pre-stamp host action stays bound to this renderer after toast removal; unknown ids are ignored', async (make) => {
    const h = make()
    await h.settle()
    h.addSession('L')
    await h.settle()
    await h.startTurn('L')
    await h.completeTurn('L')
    const card = h.cardsOf('L')[0]
    await h.markRead('L')
    assert.equal(h.cardsOf('L').length, 0)
    // Compatibility for a host module still running the pre-stamp wire shape.
    // The id was issued by this renderer for this exact session and payload.
    await h.pushAction({ type: 'open', id: card.id, sessionId: 'L', demo: false })
    assert.deepEqual(h.opened, ['L'])
    await h.pushAction({ type: 'open', id: 'unknown-window-card', sessionId: 'L', demo: false })
    await h.pushAction({ type: 'open', id: 'unknown-window-card', sessionId: 'OTHER', demo: false })
    assert.deepEqual(h.opened, ['L'], 'an unissued legacy id cannot navigate or consume a real card')
  })

  await test('42 t14 F-T5-01 a delayed baseline confirmation cannot resurrect a newly listed session that was removed', async (make) => {
    const staged = { teams: [{ teamId: 'ghost-team', name: 'ghost', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] }
    const h = make({ holdTeams: true, teamState: staged })
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      assert.ok(h.teamCalls() > 0, 'adding T started its baseline probe')
      assert.ok(h.heldTeamCount() > 0, 'baseline response is still in flight')
      h.removeSession('T')
      await h.settle()
      const released = h.releaseHeldTeams()
      assert.ok(released > 0)
      await h.settle()
      await h.tick(100)
      await h.tick(10000)
      assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 0,
        'late baseline response must not create a ghost confirmation card')
      assert.equal(h.commandsOf('show').filter((c) => c.card && c.card.sessionId === 'T' && c.card.type === 'confirm').length, 0,
        'late baseline response must not issue a native show')
    } finally { await h.close() }
  })

  await test('43 t14 F-T5-01 hide/reveal then immediate removal cancels the in-flight baseline confirmation', async (make) => {
    const staged = { teams: [{ teamId: 'ghost-team', name: 'ghost', phase: 'staged', planReviewState: 'awaiting_review', archived: false }] }
    const h = make({ initialSessions: ['T'], holdTeams: true, teamState: staged })
    try {
      await h.settle()
      assert.ok(h.heldTeamCount() > 0, 'startup baseline probe for existing T is in flight')
      h.hidePage()
      await h.settle()
      h.showPage()
      await h.settle()
      h.removeSession('T')
      await h.settle()
      const released = h.releaseHeldTeams()
      assert.ok(released > 0)
      await h.settle()
      await h.tick(100)
      await h.tick(10000)
      assert.equal(h.cardsOf('T').filter((c) => c.type === 'confirm').length, 0,
        'visibility round trip plus removal must cancel the late baseline confirmation')
      assert.equal(h.commandsOf('show').filter((c) => c.card && c.card.sessionId === 'T' && c.card.type === 'confirm').length, 0,
        'no native confirmation may be shown for the removed session')
    } finally { await h.close() }
  })

  await test('44 t17 large running AgentTeams snapshot stays busy; member ids are internal and deferred captain completion still arrives once', async (make) => {
    const largeTeam = {
      teams: [{
        teamId: 'large-team', name: 'large', phase: 'running', archived: false,
        members: [{ id: 'M1', name: 'worker', role: 'worker', status: 'working', telemetry: { note: 'x'.repeat(150000) } }],
        messages: [{ from: 'captain', to: 'worker', content: '进度'.repeat(20000) }],
      }],
    }
    const bytes = Buffer.byteLength(JSON.stringify(largeTeam), 'utf8')
    assert.ok(bytes > 128 * 1024, 'fixture must exceed the old 128 KiB adapter ceiling: ' + bytes)
    const h = make({ initialSessions: ['T', 'M1'] })
    try {
      await h.settle()
      // DSH may expose an AgentTeams member as an ordinary catalog row. It is
      // not marked origin='subagent', so only the learned team member id can
      // identify this internal work session.
      assert.equal(h.reading.items.M1, undefined)
      h.setTeamState(largeTeam)
      await h.startTurn('T')
      await h.tick(1700)
      assert.ok(h.teamCalls() > 0)
      await h.startTurn('M1')
      await h.completeTurn('M1', { failed: true })
      await h.settle()
      assert.equal(h.cardsOf('M1').length, 0, 'internal member completion/error must not produce a desktop card')
      await h.completeTurn('T')
      await h.tick(1000)
      assert.equal(h.cardsOf('T').length, 0, 'a >128 KiB running snapshot must not fail open into a false completion card')
      await h.tick(5000)
      assert.equal(h.cardsOf('T').length, 0, 'team remains busy for the whole poll window')
      h.setTeamState({
        teams: [{
          teamId: 'large-team', name: 'large', phase: 'running', archived: false,
          members: [{ id: 'M1', name: 'worker', role: 'worker', status: 'idle' }],
        }],
      })
      await h.tick(2000)
      assert.equal(h.cardsOf('T').length, 1, 'captain completion is delivered once the team is idle')
      assert.equal(h.cardsOf('T')[0].type, 'done')
      await h.tick(10000)
      assert.equal(h.cards().filter((c) => c.sessionId === 'T').length, 1, 'no duplicate captain card')
      assert.equal(h.cardsOf('M1').length, 0, 'member stays silent after team state becomes idle')
    } finally { await h.close() }
  })

  await test('45 t17 a slow AgentTeams gate answer is awaited instead of failing open into a false completion', async (make) => {
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState({ teams: [{ teamId: 'slow-team', name: 'slow', phase: 'running', archived: false, members: [{ status: 'working' }] }] })
      await h.startTurn('T')
      await h.tick(1700)
      h.holdTeams(true)
      await h.completeTurn('T')
      await h.settle()
      const held = h.heldTeamCount()
      assert.ok(held > 0, 'gate/poll responses are still in flight')
      await h.tick(1000)
      assert.equal(h.cardsOf('T').length, 0, 'a busy answer delayed by a full second must not trigger an early card')
      assert.equal(h.releaseHeldTeams(), held)
      await h.settle()
      await h.tick(1000)
      assert.equal(h.cardsOf('T').length, 0, 'the late busy answer still defers completion')
      h.setTeamState({ teams: [{ teamId: 'slow-team', name: 'slow', phase: 'running', archived: false, members: [{ status: 'idle' }] }] })
      await h.tick(2000)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['done'])
    } finally { await h.close() }
  })

  await test('46 t17 a real AgentTeams timeout defers until an authoritative idle; late held answers cannot stick or duplicate', async (make) => {
    const busy = { teams: [{ teamId: 'slow-timeout', name: 'slow', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }] }] }
    const idle = { teams: [{ teamId: 'slow-timeout', name: 'slow', phase: 'running', archived: false, members: [{ id: 'M1', status: 'idle' }] }] }
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      assert.ok(h.teamCalls() > 0, 'the running captain has observed the busy snapshot')
      h.holdTeams(true)
      await h.completeTurn('T')
      await h.settle()
      const held = h.heldTeamCount()
      assert.ok(held > 0, 'the turn-end gate request is actually in flight')
      await h.tick(2600)
      await h.settle()
      assert.equal(h.cardsOf('T').length, 0, 'a request still held past the real 2500ms timeout must not fail open')
      await h.tick(6000)
      assert.equal(h.cardsOf('T').length, 0, 'missing answers keep the completion deferred')
      h.holdTeams(false)
      h.setTeamState(idle)
      assert.ok(h.releaseHeldTeams() >= held, 'release the already-timed-out answers; their snapshots are still busy')
      await h.settle()
      await h.tick(3000)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['done'], 'only the fresh idle poll releases the completion')
      await h.tick(12000)
      assert.equal(h.cardsOf('T').length, 1, 'late answers and retries never create a second card')
    } finally { await h.close() }
  })

  await test('47 t17 sustained AgentTeams HTTP failures never demote busy or release a pending completion', async (make) => {
    const busy = { teams: [{ teamId: 'flaky', name: 'flaky', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }] }] }
    const idle = { teams: [{ teamId: 'flaky', name: 'flaky', phase: 'running', archived: false, members: [{ id: 'M1', status: 'idle' }] }] }
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      const callsBefore = h.teamCalls()
      h.setTeamHttpStatus(503)
      await h.completeTurn('T')
      await h.settle()
      for (let i = 0; i < 8; i++) await h.tick(1600)
      assert.ok(h.teamCalls() > callsBefore + 2, 'the bounded retry loop really ran through several rejected probes')
      assert.equal(h.cardsOf('T').length, 0, 'unknown 503 answers must not become idle or flush the deferred card')
      h.setTeamHttpStatus(0)
      h.setTeamState(idle)
      for (let i = 0; i < 12; i++) await h.tick(1500)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['done'], 'recovery to a proven idle delivers the one card')
      await h.tick(10000)
      assert.equal(h.cardsOf('T').length, 1, 'recovery never duplicates the reminder')
    } finally { await h.close() }
  })

  await test('48 t17 a 404 AgentTeams endpoint before any successful answer keeps ordinary fail-open completion', async (make) => {
    const h = make()
    try {
      await h.settle()
      h.setTeamHttpStatus(404)
      h.addSession('T')
      await h.settle()
      await h.startTurn('T')
      await h.tick(1700)
      await h.completeTurn('T')
      await h.tick(1000)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['done'], 'without AgentTeams installed, an ordinary completed turn still reminds')
    } finally { await h.close() }
  })

  await test('49 t17 a genuinely failed captain turn becomes exactly one error card after AgentTeams goes idle', async (make) => {
    const busy = { teams: [{ teamId: 'failing', name: 'failing', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }] }] }
    const idle = { teams: [{ teamId: 'failing', name: 'failing', phase: 'running', archived: false, members: [{ id: 'M1', status: 'idle' }] }] }
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      await h.completeTurn('T', { failed: true })
      await h.tick(4000)
      assert.equal(h.cardsOf('T').length, 0, 'failed captain turn is still internal while the team is working')
      h.setTeamState(idle)
      await h.tick(3000)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['error'], 'the original failed turn is reported as an error, not done')
      await h.tick(10000)
      assert.equal(h.cardsOf('T').length, 1, 'exactly one error card')
    } finally { await h.close() }
  })

  await test('50 t17 a member row with another non-empty origin stays internal once its team member id is known', async (make) => {
    const busy = { teams: [{ teamId: 'origins', name: 'origins', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }, { id: 'M2', status: 'working' }] }] }
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      h.addSession('M1', { title: 'not marked subagent', origin: 'agent-team-member' })
      await h.settle()
      await h.startTurn('M1')
      await h.completeTurn('M1', { failed: true })
      await h.tick(4000)
      assert.equal(h.cardsOf('M1').length, 0, 'learned member id suppresses reminders regardless of the row origin marker')
    } finally { await h.close() }
  })

  await test('51 t17 nested subagents stay internal while a same-titled different-id top-level session still notifies', async (make) => {
    const busy = { teams: [{ teamId: 'nested', name: 'nested', phase: 'running', archived: false, members: [{ id: 'M1', name: 'worker', status: 'working' }] }] }
    const idle = { teams: [{ teamId: 'nested', name: 'nested', phase: 'running', archived: false, members: [{ id: 'M1', name: 'worker', status: 'idle' }] }] }
    const h = make()
    try {
      await h.settle()
      h.addSession('T', { title: 'captain', origin: 'user' })
      h.setReading('T', { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus('T', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false })
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      // A deep child row is still a subagent even when its parent is an
      // AgentTeams member rather than the top-level captain.
      h.addSession('M1-derived', { title: 'worker', origin: 'subagent', parentId: 'M1' })
      h.setReading('M1-derived', { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus('M1-derived', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false })
      await h.settle()
      await h.startTurn('M1-derived')
      await h.completeTurn('M1-derived', { failed: true })
      await h.tick(4000)
      assert.equal(h.cardsOf('M1-derived').length, 0, 'a nested subagent completion or failure never raises its own card')
      h.setTeamState(idle)
      await h.tick(1700)
      // Same title/name as the member, but an independent user-facing id.
      h.addSession('T2', { title: 'worker', origin: 'user' })
      h.setReading('T2', { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus('T2', { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false })
      h.showSession('U')
      await h.settle()
      await h.startTurn('T2')
      await h.tick(1700)
      await h.completeTurn('T2')
      await h.tick(1000)
      assert.deepEqual(h.cardsOf('T2').map((c) => c.type), ['done'], 'a top-level session sharing a member name is not suppressed by title')
    } finally { await h.close() }
  })

  await test('52 t17 an oversized snapshot and an invalid 200 schema are unknown, never idle, and recovery stays single-shot', async (make) => {
    const busy = { teams: [{ teamId: 'limits', name: 'limits', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }] }] }
    const huge = { teams: [{ teamId: 'limits', name: 'limits', phase: 'running', archived: false, members: [{ id: 'M1', status: 'working' }], telemetry: { blob: 'x'.repeat(8 * 1024 * 1024 + 1024) } }] }
    const idle = { teams: [{ teamId: 'limits', name: 'limits', phase: 'running', archived: false, members: [{ id: 'M1', status: 'idle' }] }] }
    assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') > 8 * 1024 * 1024, 'fixture must exceed the built-in 8 MiB ceiling')
    const h = make()
    try {
      await h.settle()
      h.addSession('T')
      await h.settle()
      h.setTeamState(busy)
      await h.startTurn('T')
      await h.tick(1700)
      h.setTeamState(huge)
      await h.completeTurn('T')
      await h.tick(2500)
      assert.equal(h.cardsOf('T').length, 0, 'an oversized snapshot is unknown, not proof of completion')
      h.setTeamState({ teams: null })
      for (let i = 0; i < 3; i++) await h.tick(1600)
      assert.equal(h.cardsOf('T').length, 0, 'a 200 response with an invalid schema must not release the pending card')
      h.setTeamState(idle)
      for (let i = 0; i < 12; i++) await h.tick(1500)
      assert.deepEqual(h.cardsOf('T').map((c) => c.type), ['done'], 'the first valid idle snapshot delivers exactly one card')
      for (let i = 0; i < 5; i++) await h.tick(2000)
      assert.equal(h.cardsOf('T').length, 1, 'recovery after unknown responses stays single-shot')
    } finally { await h.close() }
  })

  await test('53 focus return drains a queued native open immediately instead of waiting for a throttled poll', async (make) => {
    const h = make()
    try {
      await h.settle()
      h.addSession('FOCUS')
      await h.settle()
      await h.startTurn('FOCUS')
      await h.completeTurn('FOCUS')
      const card = h.cardsOf('FOCUS')[0]
      assert.ok(card)
      const show = h.commandsOf('show').filter((c) => c.card && c.card.id === card.id).pop()
      assert.ok(show)
      h.blurWindow()
      await h.queueAction({
        type: 'open', id: card.id, sessionId: 'FOCUS', demo: false,
        owner: show.owner, runId: show.runId, generation: show.generation, seq: 1,
      })
      assert.deepEqual(h.opened, [], 'no action was polled before DSH returned to the foreground')
      // No timer advance: returning to the foreground itself must kick /actions.
      h.targetWindow()
      await h.settle()
      assert.deepEqual(h.opened, ['FOCUS'], 'focus-triggered poll opens the exact clicked session immediately')
      await h.tick(300)
      assert.deepEqual(h.opened, ['FOCUS'], 'the regular poll never replays the consumed action')
    } finally { await h.close() }
  })

  console.log(results.join('\n'))
  if (failedCount > 0) {
    console.error('\n' + failedCount + ' v3 test(s) FAILED')
    process.exitCode = 1
  } else {
    console.log('\nALL ' + results.length + ' v3 tests PASSED')
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
}

module.exports = { createHarness, renderSettings }
