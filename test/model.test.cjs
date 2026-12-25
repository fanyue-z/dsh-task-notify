'use strict'

// Deterministic, replayable property suite for the real renderer engine.
// Every scenario seeds a tiny independent model of what the user has seen and
// executes random, interleaved renderer operations against the unmodified
// client bundle with a virtual clock and a mock native host.
const test = require('node:test')
const assert = require('node:assert/strict')
const { createHarness } = require('./engine.test.cjs')

const BASE_SEED = 0x5eed2026
const SCENARIOS = 512
const MIN_STEPS = 18
const MAX_STEPS = 26

function rngFor(seed) {
  let state = seed >>> 0
  return function () {
    state = (state + 0x6D2B79F5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function failed(message) { throw new Error(message) }

async function runScenario(seed, scenario) {
  const rng = rngFor(seed)
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  const ids = ['M-A', 'M-B', 'M-C', 'M-D']
  const h = createHarness()
  const trace = []
  const local = {
    active: new Map(), // id -> user | subagent
    view: null,
    focused: true,
    visible: true,
    cards: new Map(), // id -> metadata at creation
    announced: new Set(), // card ids actually shown
    opened: 0,
  }
  const state = () => local.active
  const isUnread = (id) => {
    const r = h.reading.items[id]
    return !!r && (r.manualUnread === true || (Number(r.completedTurn) || 0) > (Number(r.readTurn) || 0))
  }
  const currentlyViewing = (id) => local.focused && local.visible && local.view === id
  function fail(step, op, why, extra) {
    return failed('model seed=' + seed + ' scenario=' + scenario + ' step=' + step + ' op=' + JSON.stringify(op) + ' :: ' + why + ' ' + JSON.stringify(Object.assign({
      active: Array.from(local.active), view: local.view, focused: local.focused, visible: local.visible,
      reading: h.reading.items, cards: h.cards(), announced: Array.from(local.announced), trace,
    }, extra || {})))
  }
  let count = 0
  try {
    await h.settle() // initialize baseline before any random operation
    count = MIN_STEPS + Math.floor(rng() * (MAX_STEPS - MIN_STEPS + 1))
    for (let step = 0; step < count; step++) {
      const inactive = ids.filter((id) => !state().has(id))
      const activeUser = Array.from(state()).filter(([id, kind]) => kind === 'user').map(([id]) => id)
      const active = Array.from(state().keys())
      const choices = []
      if (inactive.length) choices.push('add')
      if (active.length) {
        const startable = active.filter((id) => !isUnread(id) && !h.cardsOf(id).length)
        if (startable.length) choices.push('complete')
        if (active.some((id) => isUnread(id))) choices.push('read')
      }
      if (activeUser.length) choices.push('switch')
      choices.push('focus')
      if (h.cards().length) choices.push('action')
      choices.push('republish')
      const opName = pick(choices)
      let op
      const beforeCards = new Map(h.cards().map((c) => [c.id, JSON.stringify(c)]))
      const beforeShows = h.commandsOf('show').length
      const beforeOpened = h.opened.length
      if (opName === 'add') {
        const id = pick(inactive)
        const kind = rng() < 0.18 ? 'subagent' : 'user'
        op = { op: 'add', id, kind }
        local.active.set(id, kind)
        h.addSession(id, { title: '随机会话 ' + id, origin: kind === 'subagent' ? 'subagent' : 'user' })
        if (kind === 'user') {
          h.setReading(id, { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
          h.setStatus(id, { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false })
        }
        await h.tick(0)
      } else if (opName === 'complete') {
        const id = pick(active)
        // Do not start a new turn while the previous one is still unread or
        // displayed; that would need a more complex two-reminder oracle.
        if (isUnread(id) || h.cardsOf(id).length) continue
        const failedTurn = rng() < 0.35
        op = { op: 'complete', id, failed: failedTurn, origin: state().get(id), viewing: currentlyViewing(id) }
        await h.startTurn(id)
        await h.completeTurn(id, { failed: failedTurn })
        await h.tick(0)
        // A new turn is never announced while the user is looking at that
        // visible, focused conversation; background, minimized and subagent
        // sessions follow their own rules below.
        const added = h.cards().filter((c) => !beforeCards.has(c.id))
        if (currentlyViewing(id) && added.some((c) => c.sessionId === id)) {
          fail(step, op, 'a focused, visible current conversation must not announce a new card')
        }
        const eligible = state().get(id) === 'user' && !currentlyViewing(id) && isUnread(id)
        if (eligible) {
          const mine = added.filter((c) => c.sessionId === id)
          if (mine.length !== 1) fail(step, op, 'an eligible background completion must announce exactly one card', { added })
          const c = mine[0]
          if (c.type !== (failedTurn ? 'error' : 'done')) fail(step, op, 'card type must match the terminal state', { card: c })
        } else if (added.some((c) => c.sessionId === id)) {
          fail(step, op, 'subagent, read, or suppressed turns must not create a card', { added })
        }
      } else if (opName === 'read') {
        const id = pick(active.filter((x) => isUnread(x)))
        op = { op: 'read', id }
        await h.markRead(id)
      } else if (opName === 'switch') {
        const id = pick(activeUser)
        op = { op: 'switch', id }
        local.view = id
        h.showSession(id)
        await h.settle()
      } else if (opName === 'focus') {
        let kind
        if (rng() < 0.22) kind = local.visible ? 'hide' : 'show'
        else { kind = local.focused ? 'blur' : 'focus' }
        op = { op: kind }
        if (kind === 'blur') { local.focused = false; h.blurWindow() }
        else if (kind === 'focus') { local.focused = true; h.targetWindow() }
        else if (kind === 'hide') { local.visible = false; h.hidePage() }
        else { local.visible = true; h.showPage() }
        await h.tick(0)
      } else if (opName === 'action') {
        const target = pick(h.cards())
        const type = rng() < 0.5 ? 'open' : 'close'
        op = { op: 'action', type, id: target.id, sessionId: target.sessionId }
        local.cards.delete(target.id)
        await h.pushAction({ type, id: target.id, sessionId: target.sessionId, demo: false })
        if (type === 'open' && h.opened.length !== beforeOpened + 1) fail(step, op, 'primary must open its own conversation exactly once', { opened: h.opened })
        if (type === 'close' && h.opened.length !== beforeOpened) fail(step, op, 'close must not navigate')
        // Re-publishing the same terminal state must not resurrect a reminder
        // already acknowledged from the native host.
        if (type === 'open' || type === 'close') {
          h.setStatus(target.sessionId, { running: false })
          h.setReading(target.sessionId, {})
          await h.settle()
        }
      } else {
        const id = pick(active)
        op = { op: 'republish', id }
        const row = h.statusSnapshot().get(id) || { running: false }
        h.setStatus(id, { running: row.running, completionUnread: row.completionUnread, completionFailed: row.completionFailed })
        h.setReading(id, {})
        await h.settle()
      }
      trace.push(op)
      // ---- invariants after every observable step ---------------------------
      const after = h.cards()
      for (const c of after) {
        if (!local.active.has(c.sessionId)) fail(step, op, 'removed/never-listed session has a native card', { card: c })
        if (local.active.get(c.sessionId) === 'subagent') fail(step, op, 'subagent got a native card', { card: c })
        if (c.demo !== false) fail(step, op, 'random user sessions must never be marked demo', { card: c })
        if ((c.type === 'done' || c.type === 'error') && !isUnread(c.sessionId)) fail(step, op, 'read turn still has a done/error card', { card: c })
        if (!local.cards.has(c.id)) {
          if (currentlyViewing(c.sessionId)) fail(step, op, 'new card appeared for the focused visible conversation', { card: c })
          if (beforeCards.has(c.id)) fail(step, op, 'same card id was recreated after disappearing')
        }
        local.cards.set(c.id, { sessionId: c.sessionId, type: c.type, failed: c.type === 'error' })
      }
      for (const [id, meta] of Array.from(local.cards)) {
        if (!after.some((c) => c.id === id)) local.cards.delete(id)
      }
      for (const id of active) {
        if (!isUnread(id) && h.cardsOf(id).some((c) => c.type === 'done' || c.type === 'error')) {
          fail(step, op, 'read completion reminders were not removed', { id, cards: h.cardsOf(id) })
        }
      }
      if (h.notifications.length !== 0) fail(step, op, 'renderer must never fall back to web Notifications')
      const shows = h.commandsOf('show').slice(beforeShows)
      for (const s of shows) {
        if (!s || !s.card || !s.card.id) fail(step, op, 'malformed show command', { show: s })
        if (local.announced.has(s.card.id)) {
          // A single acknowledged show is the only legal first delivery in
          // this no-fault model. Retries are covered by the host fault tests.
          fail(step, op, 'duplicate show for an already acknowledged card', { show: s })
        }
        local.announced.add(s.card.id)
      }
    }
  } finally {
    await h.close()
  }
  return count
}

test('A1 deterministic model: 512 seeded random session/focus/read/action traces obey the reminder invariants', async (t) => {
  // Replay only one failing scenario with the same fixed seed:
  //   MODEL_SCENARIO=123 node --test test/model.test.cjs
  const only = process.env.MODEL_SCENARIO !== undefined ? Number(process.env.MODEL_SCENARIO) : null
  const base = process.env.MODEL_SEED !== undefined ? (Number(process.env.MODEL_SEED) >>> 0) : BASE_SEED
  const scenarios = only === null ? SCENARIOS : 1
  let steps = 0
  for (let i = 0; i < scenarios; i++) {
    const scenario = only === null ? i : only
    const seed = (base + Math.imul(scenario, 0x9E3779B1)) >>> 0
    steps += await runScenario(seed, scenario)
  }
  t.diagnostic('model seed=' + base + ' scenarios=' + scenarios + ' steps=' + steps + ' (virtual clock, no sleeps)')
  assert.ok(steps >= 500, 'property run must exercise at least 500 random steps')
})

async function runPendingScenario(seed, scenario) {
  const rng = rngFor((seed ^ 0x51a7e11) >>> 0)
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  const ids = ['C-A', 'C-B', 'C-C']
  const h = createHarness()
  const trace = []
  const active = new Set()
  const pending = new Map() // id -> request key (never reused in one scenario)
  const announced = new Map() // id -> key whose confirm card is live
  const canceled = new Map() // id -> key
  const shownIds = new Set()
  let keySeq = 0
  let view = null
  let focused = true
  let count = 14
  const viewing = (id) => focused && view === id
  function fail(step, op, why, extra) {
    return failed('pending-model seed=' + seed + ' scenario=' + scenario + ' step=' + step + ' op=' + JSON.stringify(op) + ' :: ' + why + ' ' + JSON.stringify(Object.assign({
      active: Array.from(active), pending: Array.from(pending), announced: Array.from(announced), canceled: Array.from(canceled), view, focused, cards: h.cards(), trace,
    }, extra || {})))
  }
  try {
    await h.settle()
    // Start with two background conversations and one explicitly viewed one.
    for (const id of ids.slice(0, 2)) {
      active.add(id)
      h.addSession(id, { title: '确认会话 ' + id, origin: 'user' })
      h.setReading(id, { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus(id, { running: false, pendingInteraction: undefined })
    }
    view = ids[1]
    h.showSession(view)
    h.targetWindow()
    await h.settle()
    count = 14 + Math.floor(rng() * 8)
    for (let step = 0; step < count; step++) {
      const list = Array.from(active)
      const inactive = ids.filter((id) => !active.has(id))
      const withPending = list.filter((id) => pending.has(id))
      const withoutPending = list.filter((id) => !pending.has(id))
      const choices = ['focus']
      if (inactive.length) choices.push('add')
      if (withoutPending.length) choices.push('newPending')
      if (withPending.length) choices.push('republish', 'clear', 'remove')
      choices.push('switch')
      const name = pick(choices)
      let op
      const showsBefore = h.commandsOf('show').length
      if (name === 'add') {
        const id = pick(inactive)
        op = { op: 'add', id }
        active.add(id)
        h.addSession(id, { title: '确认会话 ' + id, origin: 'user' })
        h.setReading(id, { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
        h.setStatus(id, { running: false, pendingInteraction: undefined })
        await h.tick(0)
      } else if (name === 'newPending') {
        const id = pick(withoutPending)
        const key = 'req-' + (++keySeq)
        op = { op: 'newPending', id, key, viewing: viewing(id) }
        pending.set(id, { key, tool: 'tool-' + key })
        h.setStatus(id, { running: true, pendingInteraction: { key, kind: 'approval', toolName: 'tool-' + key } })
        await h.settle()
        if (viewing(id) && h.cardsOf(id).some((c) => c.type === 'confirm')) {
          fail(step, op, 'a pending confirmation observed only while focused was announced immediately')
        }
      } else if (name === 'republish') {
        const id = pick(withPending)
        const rec = pending.get(id)
        op = { op: 'republish', id, key: rec.key }
        h.setStatus(id, { running: true, pendingInteraction: { key: rec.key, kind: 'approval', toolName: rec.tool } })
        await h.settle()
        if (h.commandsOf('show').length !== showsBefore) fail(step, op, 'republishing the same request key issued another show')
      } else if (name === 'clear') {
        const id = pick(withPending)
        const rec = pending.get(id)
        op = { op: 'clear', id, key: rec.key }
        pending.delete(id)
        announced.delete(id)
        canceled.set(id, rec.key)
        h.setStatus(id, { running: false, pendingInteraction: undefined })
        await h.settle()
        if (h.cardsOf(id).some((c) => c.type === 'confirm')) fail(step, op, 'clearing the pending request left a confirmation card')
      } else if (name === 'remove') {
        const id = pick(list)
        op = { op: 'remove', id }
        active.delete(id)
        pending.delete(id)
        announced.delete(id)
        if (view === id) view = null
        h.removeSession(id)
        await h.settle()
        if (h.cardsOf(id).length) fail(step, op, 'removed conversation kept a confirmation card')
      } else if (name === 'switch') {
        const id = rng() < 0.15 ? null : pick(list)
        op = { op: 'switch', id }
        view = id
        h.showSession(id)
        await h.tick(0)
      } else {
        focused = !focused
        op = { op: focused ? 'focus' : 'blur' }
        if (focused) { h.targetWindow() } else { h.blurWindow() }
        await h.tick(focused ? 250 : 0)
      }
      trace.push(op)
      // ---- pending-confirmation invariants --------------------------------
      for (const [id, rec] of pending) {
        if (!active.has(id)) fail(step, op, 'pending model retained an inactive conversation')
        if (!announced.has(id) && !viewing(id)) {
          const cs = h.cardsOf(id).filter((c) => c.type === 'confirm')
          if (cs.length !== 1 || !String(cs[0].detail).includes(rec.tool)) {
            fail(step, op, 'a still-pending confirmation that is no longer focused was not released once', { id, cs })
          }
          announced.set(id, rec.key)
        }
        const cs = h.cardsOf(id).filter((c) => c.type === 'confirm')
        if (announced.has(id)) {
          if (announced.get(id) !== rec.key) fail(step, op, 'stale confirmation key remained live')
          if (cs.length !== 1 || !String(cs[0].detail).includes(rec.tool)) fail(step, op, 'announced pending key does not own exactly its card', { id, cs })
        } else if (cs.length !== 0) {
          fail(step, op, 'a focused deferred confirmation unexpectedly has a card', { id, cs })
        }
      }
      for (const id of list) {
        if (pending.has(id)) continue
        if (h.cardsOf(id).some((c) => c.type === 'confirm')) fail(step, op, 'resolved/cancelled conversation has a ghost confirm card', { id })
      }
      for (const s of h.commandsOf('show').slice(showsBefore)) {
        if (!s || !s.card) fail(step, op, 'malformed confirm show')
        if (shownIds.has(s.card.id)) fail(step, op, 'same confirm card id was sent twice', { show: s })
        shownIds.add(s.card.id)
      }
    }
  } finally {
    await h.close()
  }
  return count
}

test('A2 deterministic model: random pending confirmation, focus/blur, new keys, republish and cancellation', async (t) => {
  const only = process.env.PENDING_SCENARIO !== undefined ? Number(process.env.PENDING_SCENARIO) : null
  const base = process.env.PENDING_SEED !== undefined ? (Number(process.env.PENDING_SEED) >>> 0) : BASE_SEED
  const scenarios = only === null ? 96 : 1
  let steps = 0
  for (let i = 0; i < scenarios; i++) {
    const scenario = only === null ? i : only
    const seed = (base + Math.imul(scenario + 1000, 0x85ebca6b)) >>> 0
    steps += await runPendingScenario(seed, scenario)
  }
  t.diagnostic('pending-model seed=' + base + ' scenarios=' + scenarios + ' steps=' + steps + ' (virtual clock, no sleeps)')
  assert.ok(steps >= 500, 'pending property run must exercise at least 500 random steps')
})

async function runCustomAdapterScenario(seed, scenario) {
  const rng = rngFor((seed ^ 0x0ad4a97e) >>> 0)
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  const ids = ['W-A', 'W-B', 'W-C']
  const signals = new Map(ids.map((id) => [id, { state: 'busy' }]))
  const adapterRequests = []
  // Exercise the public third-party extension point, not a built-in shortcut.
  const h = createHarness({
    fetchWrapper(base) {
      return async function (url, init) {
        const parsed = new URL(String(url), 'http://local.test')
        if (parsed.pathname === '/mock-wait') {
          const id = parsed.searchParams.get('session')
          adapterRequests.push(id)
          const body = JSON.parse(JSON.stringify(signals.get(id) || { state: 'unknown' }))
          if (body.state === 'needs-user') {
            body.kind = 'approval'
            body.title = '自定义适配器确认'
            body.detail = 'CUSTOM ' + body.requestKey
            body.eyebrow = '等待确认'
            body.osLabel = '自定义确认'
          }
          const text = JSON.stringify(body)
          const bytes = new TextEncoder().encode(text)
          return {
            ok: true, status: 200, headers: { get: () => null }, text: async () => text, json: async () => body,
            body: {
              getReader() {
                let sent = false
                return { async read() { if (sent) return { done: true }; sent = true; return { done: false, value: bytes } }, async cancel() {} }
              },
              async cancel() {},
            },
          }
        }
        return base(url, init)
      }
    },
  })
  const trace = []
  const active = new Set(ids)
  const announced = new Map()
  const acked = new Set()
  const seenIds = new Set()
  let liveIds = new Set()
  let keySeq = 0
  let view = ids[0]
  let focused = true
  let count = 16
  const viewing = (id) => focused && view === id
  function fail(step, op, why, extra) {
    return failed('adapter-model seed=' + seed + ' scenario=' + scenario + ' step=' + step + ' op=' + JSON.stringify(op) + ' :: ' + why + ' ' + JSON.stringify(Object.assign({
      active: Array.from(active), signals: Array.from(signals), announced: Array.from(announced), acked: Array.from(acked),
      view, focused, cards: h.cards(), trace,
      requests: h.requests.slice(-12), adapterRequests: adapterRequests.slice(-20), commands: h.commands.slice(-8),
    }, extra || {})))
  }
  let unregister = null
  try {
    await h.settle()
    for (const id of ids) {
      h.addSession(id, { title: '自定义等待会话 ' + id, origin: 'user' })
      h.setReading(id, { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus(id, { running: true, pendingInteraction: undefined })
    }
    view = ids[0]
    h.showSession(view)
    h.targetWindow()
    unregister = h.window.dshTaskNotify.registerWaitingAdapter({
      id: 'custom-wait', endpoint: '/mock-wait', query: { session: '{sessionId}' }, timeoutMs: 500,
      classify: (body) => body,
    })
    await h.settle()
    count = 18 + Math.floor(rng() * 8)
    for (let step = 0; step < count; step++) {
      const list = Array.from(active)
      const cards = h.cards()
      const choices = ['needs', 'needs', 'busy', 'idle', 'focus', 'switch']
      if (cards.length) choices.push('action')
      if (active.size > 1) choices.push('remove')
      const name = pick(choices)
      let op
      if (name === 'needs') {
        const id = pick(list)
        const key = 'wait-' + (++keySeq)
        signals.set(id, { state: 'needs-user', requestKey: key })
        op = { op: 'needs', id, key, viewing: viewing(id) }
      } else if (name === 'busy' || name === 'idle') {
        const id = pick(list)
        signals.set(id, { state: name })
        op = { op: name, id }
      } else if (name === 'focus') {
        focused = !focused
        op = { op: focused ? 'focus' : 'blur' }
        if (focused) h.targetWindow()
        else h.blurWindow()
      } else if (name === 'switch') {
        view = rng() < 0.15 ? null : pick(list)
        op = { op: 'switch', id: view }
        h.showSession(view)
      } else if (name === 'remove') {
        const id = pick(list.filter((x) => x !== view || !focused))
        active.delete(id)
        signals.delete(id)
        announced.delete(id)
        op = { op: 'remove', id }
        h.removeSession(id)
      } else {
        const target = pick(cards)
        const type = rng() < 0.5 ? 'open' : 'close'
        const cardKey = String(target.detail).replace(/^CUSTOM /, '')
        op = { op: 'action', type, id: target.id, sessionId: target.sessionId, requestKey: cardKey }
        const beforeOpened = h.opened.length
        acked.add(cardKey)
        announced.delete(target.sessionId)
        await h.pushAction({ type, id: target.id, sessionId: target.sessionId, demo: false })
        if (type === 'open' && h.opened.length !== beforeOpened + 1) fail(step, op, 'primary did not open its own session')
        if (type === 'close' && h.opened.length !== beforeOpened) fail(step, op, 'close navigated')
      }
      trace.push(op)
      // One fast poll is due every 1500ms for running conversations. Advance
      // enough for every active poller to answer and all handler microtasks to run.
      await h.tick(1600)
      await h.tick(1600)
      for (const card of h.cards()) {
        if (!liveIds.has(card.id) && seenIds.has(card.id)) fail(step, op, 'adapter card id was recreated', { card })
        seenIds.add(card.id)
        if (!active.has(card.sessionId)) fail(step, op, 'removed session kept an adapter card', { card })
        if (card.type !== 'confirm' || !/^CUSTOM wait-\d+$/.test(String(card.detail))) fail(step, op, 'unexpected card from custom adapter run', { card })
        if (card.demo !== false) fail(step, op, 'custom adapter card is unexpectedly demo', { card })
      }
      for (const id of ids) {
        if (!active.has(id)) {
          if (h.cardsOf(id).length) fail(step, op, 'inactive id has a card', { id })
          continue
        }
        const sig = signals.get(id)
        const mine = h.cardsOf(id)
        if (sig.state !== 'needs-user') {
          if (mine.length) fail(step, op, 'busy/idle adapter confirmation was not withdrawn', { id, sig, mine })
          announced.delete(id)
          continue
        }
        const key = sig.requestKey
        if (acked.has(key)) {
          if (mine.length) fail(step, op, 'acknowledged adapter request reappeared', { id, key, mine })
          announced.delete(id)
          continue
        }
        const expected = !viewing(id) || announced.get(id) === key ? 1 : 0
        if (mine.length !== expected) fail(step, op, 'wrong custom confirmation visibility', { id, key, viewing: viewing(id), expected, mine })
        if (expected === 1) {
          if (mine[0].detail !== 'CUSTOM ' + key) fail(step, op, 'confirmation carries a stale or wrong key', { id, key, mine })
          announced.set(id, key)
        }
      }
      assert.equal(h.notifications.length, 0, 'custom adapter path fell back to page notifications')
      liveIds = new Set(h.cards().map((c) => c.id))
    }
  } finally {
    if (typeof unregister === 'function') unregister()
    await h.close()
  }
  return count
}

test('A3 deterministic model: random custom waiting adapter signals, focus, new keys, actions and removal', async (t) => {
  const only = process.env.ADAPTER_SCENARIO !== undefined ? Number(process.env.ADAPTER_SCENARIO) : null
  const base = process.env.ADAPTER_SEED !== undefined ? (Number(process.env.ADAPTER_SEED) >>> 0) : BASE_SEED
  const scenarios = only === null ? 64 : 1
  let steps = 0
  for (let i = 0; i < scenarios; i++) {
    const scenario = only === null ? i : only
    const seed = (base + Math.imul(scenario + 2000, 0x27d4eb2f)) >>> 0
    steps += await runCustomAdapterScenario(seed, scenario)
  }
  t.diagnostic('adapter-model seed=' + base + ' scenarios=' + scenarios + ' steps=' + steps + ' (public custom adapter, virtual clock)')
  assert.ok(steps >= 500, 'custom-adapter property run must exercise at least 500 random steps')
})

async function runMixedTeamScenario(seed, scenario) {
  const rng = rngFor(seed)
  const pick = (arr) => arr[Math.floor(rng() * arr.length)]
  const h = createHarness()
  // Deliberately omit origin='subagent' on the member row: real AgentTeams
  // member ids are learned from the state snapshot and remain internal.
  const snapshot = (active) => ({
    teams: [{
      teamId: 'model-team', name: 'model', phase: 'running', archived: false,
      members: [
        { id: 'M1', name: 'worker', role: 'worker', status: active ? 'working' : 'idle' },
        { id: 'M2', name: 'reviewer', role: 'reviewer', status: active ? 'working' : 'idle' },
      ],
    }],
  })
  let teamActive = true
  let httpBroken = false
  let memberRunning = false
  let captainRunning = false
  let captainDone = false
  let captainFailed = false
  let focused = true
  let memberCompletions = 0
  let steps = 0
  const trace = []
  const fail = (step, op, why, extra) => failed('mixed-team seed=' + seed + ' scenario=' + scenario + ' step=' + step +
    ' op=' + JSON.stringify(op) + ' :: ' + why + ' ' + JSON.stringify(Object.assign({
      trace, teamActive, httpBroken, memberRunning, captainRunning, captainDone, captainFailed, focused,
      reading: h.reading.items, cards: h.cards(), teamCalls: h.teamCalls(),
    }, extra || {})))
  try {
    await h.settle()
    h.setTeamState(snapshot(true))
    for (const spec of [
      { id: 'T', title: 'captain', origin: 'user' },
      { id: 'M1', title: 'teammate without a subagent marker' },
      { id: 'U', title: 'other conversation', origin: 'user' },
    ]) {
      h.addSession(spec.id, spec)
      h.setReading(spec.id, { completedTurn: 0, readTurn: 0, failed: false, manualUnread: false })
      h.setStatus(spec.id, { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false })
    }
    h.showSession('U')
    await h.settle()
    await h.startTurn('T')
    captainRunning = true
    await h.tick(1700)
    assert.ok(h.teamCalls() > 0, 'mixed-team baseline must have observed the snapshot')
    for (let step = 0; step < 8; step++) {
      let opName = pick(['team', 'team', 'member', 'member', 'member', 'member', 'captain', 'captain', 'http', 'http', 'focus', 'tick'])
      let op = { op: opName }
      if (opName === 'team') {
        if (teamActive) teamActive = false
        else if (!(captainDone && h.cardsOf('T').length)) teamActive = true
        else teamActive = false
        h.setTeamState(snapshot(teamActive))
        op = { op: 'team', active: teamActive }
      } else if (opName === 'member') {
        if (!memberRunning) {
          await h.startTurn('M1')
          memberRunning = true
          op = { op: 'member-start', id: 'M1' }
        } else {
          const failedMember = rng() < 0.5
          await h.completeTurn('M1', { failed: failedMember })
          memberRunning = false
          memberCompletions += 1
          op = { op: 'member-complete', id: 'M1', failed: failedMember }
          await h.markRead('M1')
        }
      } else if (opName === 'captain') {
        if (captainRunning) {
          captainFailed = rng() < 0.4
          await h.completeTurn('T', { failed: captainFailed })
          captainRunning = false
          captainDone = true
          op = { op: 'captain-complete', failed: captainFailed }
        } else {
          op = { op: 'noop-captain' }
        }
      } else if (opName === 'http') {
        httpBroken = !httpBroken
        h.setTeamHttpStatus(httpBroken ? 503 : 0)
        op = { op: 'http', status: httpBroken ? 503 : 0 }
      } else if (opName === 'focus') {
        focused = !focused
        if (focused) h.targetWindow()
        else h.blurWindow()
        op = { op: 'focus', focused }
      } else {
        op = { op: 'tick' }
      }
      trace.push(op)
      await h.tick(pick([0, 100, 800, 1600, 3000]))
      await h.settle()
      steps += 1
      const mine = h.cardsOf('T')
      if (h.cardsOf('M1').length) fail(step, op, 'an internal team member produced a desktop card', { memberCards: h.cardsOf('M1') })
      if (mine.length > 1) fail(step, op, 'captain has more than one card', { mine })
      if (mine.length && !captainDone) fail(step, op, 'captain card appeared before its terminal state', { mine })
      if (mine.length && mine[0].type !== (captainFailed ? 'error' : 'done')) fail(step, op, 'captain card has the wrong terminal type', { mine, captainFailed })
      if (teamActive && mine.length) fail(step, op, 'a running team must not show its captain completion', { mine })
      if (!h.cards().every((c) => c.sessionId !== 'M1')) fail(step, op, 'another member card leaked into the host', { cards: h.cards() })
    }
    // Every scenario finishes its captain turn, removes transient transport
    // failures and lets the bounded poll observe the final idle snapshot.
    if (captainRunning) {
      captainFailed = rng() < 0.4
      await h.completeTurn('T', { failed: captainFailed })
      captainRunning = false
      captainDone = true
    }
    teamActive = false
    httpBroken = false
    h.setTeamHttpStatus(0)
    h.setTeamState(snapshot(false))
    for (let i = 0; i < 18; i++) await h.tick(1000)
    const finalCards = h.cardsOf('T')
    if (finalCards.length !== 1) fail('final', { op: 'drain' }, 'captain did not finish with exactly one card', { finalCards })
    if (finalCards[0].type !== (captainFailed ? 'error' : 'done')) fail('final', { op: 'drain' }, 'final card type differs from the turn outcome', { finalCards, captainFailed })
    for (let i = 0; i < 8; i++) await h.tick(2000)
    if (h.cardsOf('T').length !== 1) fail('final', { op: 'duplicate-drain' }, 'captain card duplicated after recovery', { cards: h.cardsOf('T') })
    if (h.cards().some((c) => c.sessionId === 'M1')) fail('final', { op: 'duplicate-drain' }, 'member card appeared during final drain', { cards: h.cards() })
    assert.equal(h.notifications.length, 0, 'mixed team model never falls back to page notifications')
    return { steps, memberCompletions }
  } finally {
    await h.close()
  }
}

test('A4 deterministic model: running AgentTeams, random member completions, transport failures and focus transitions stay sound', async (t) => {
  let steps = 0
  let memberCompletions = 0
  for (let i = 0; i < 64; i++) {
    const seed = (BASE_SEED + Math.imul(i + 3000, 0x27d4eb2f)) >>> 0
    const result = await runMixedTeamScenario(seed, i)
    steps += result.steps
    memberCompletions += result.memberCompletions
  }
  t.diagnostic('mixed-team-model scenarios=64 steps=' + steps + ' memberCompletions=' + memberCompletions + ' (real client + virtual clock)')
  assert.ok(steps >= 500, 'mixed-team property run must exercise at least 500 random steps')
  assert.ok(memberCompletions >= 64, 'mixed-team run must exercise many member completions while the captain is active')
})
