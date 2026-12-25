'use strict'

// Isolated host/bridge regressions. No real helper process or desktop window
// is created here: a fake child speaks the same stdin/stdout lines, while the
// actual lib/index.js bridge and the actual client bundle run unchanged.
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { pathToFileURL } = require('node:url')
const { createHarness } = require('./engine.test.cjs')

const ROOT = path.resolve(__dirname, '..')
const bridgeModule = import(pathToFileURL(path.join(ROOT, 'lib', 'index.js')).href)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(probe, timeout = 2500, what = 'condition') {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what)
    await delay(10)
  }
}

// The fake helper mirrors only observable native semantics: a card is keyed
// by its globally unique id, carries its owner, folds only for its owner, and
// emits owner-tagged primary/close events. It deliberately ignores duplicate
// shows for a live id, like the WPF dictionary does.
function createFakeHelper(mode) {
  const state = {
    mode: mode || 'healthy',
    cards: new Map(),
    procs: [],
    spawnTimes: [],
    commands: [],
    showWrites: 0,
    healthy: false,
  }
  function spawn() {
    const proc = new EventEmitter()
    proc.killed = false
    proc.exitCode = null
    proc.stdin = {
      destroyed: false,
      writableEnded: false,
      writable: true,
      destroyedByHost: false,
      write(line) {
        if (this.destroyed) throw new Error('destroyed')
        const message = JSON.parse(line)
        state.commands.push(message)
        if (message.cmd === 'show') {
          state.showWrites += 1
          if (state.cards.has(message.card.id)) return true
          state.cards.set(message.card.id, {
            owner: message.owner,
            card: message.card,
            collapsed: message.collapsed === true,
          })
        } else if (message.cmd === 'remove') {
          const entry = state.cards.get(message.id)
          if (entry && entry.owner === message.owner) state.cards.delete(message.id)
        } else if (message.cmd === 'reset') {
          for (const [id, entry] of Array.from(state.cards)) {
            if (entry.owner === message.owner) state.cards.delete(id)
          }
        } else if (message.cmd === 'collapseAll') {
          for (const entry of state.cards.values()) {
            if (entry.owner === message.owner) entry.collapsed = true
          }
        }
        return true
      },
      destroy() { this.destroyed = true; this.destroyedByHost = true; this.writable = false },
      end() { this.writableEnded = true; this.writable = false },
    }
    proc.stdout = new EventEmitter()
    proc.stdout.setEncoding = () => {}
    proc.stderr = new EventEmitter()
    proc.stderr.setEncoding = () => {}
    proc.kill = () => { proc.killed = true; proc.exitCode = 0 }
    state.procs.push(proc)
    state.spawnTimes.push(Date.now())
    const currentMode = state.mode
    if (currentMode === 'error-close') state.mode = 'healthy'
    setImmediate(() => {
      if (currentMode === 'error-close') {
        proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
        proc.emit('close', -4058)
      } else if (currentMode === 'exit-fast' && !state.healthy) {
        proc.emit('exit', 1)
      } else if (currentMode === 'pending') {
        // Deliberately stay between spawn and the ready notification so tests
        // can exercise an in-flight spawn being cancelled by dispose.
      } else {
        proc.emit('spawn')
      }
    })
    return proc
  }
  function event(name, id, options = {}) {
    const entry = state.cards.get(id)
    if (!entry) throw new Error('fake helper has no card ' + id)
    state.cards.delete(id)
    const payload = {
      event: name, id,
      sessionId: entry.card.sessionId,
      demo: entry.card.demo === true,
    }
    if (!options.legacy) payload.owner = entry.owner
    const proc = state.procs[state.procs.length - 1]
    proc.stdout.emit('data', JSON.stringify(payload) + '\n')
  }
  return { state, spawn, event }
}

async function startHost(helper, overrides = {}) {
  const { startBridge } = await bridgeModule
  const routes = new Map()
  const ctx = {
    get(name) {
      if (name === 'webServer') return ctx.webServer
      if (name === 'connection') return { requestRejection: () => undefined }
      return undefined
    },
    webServer: {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
    },
    effect() {},
  }
  const bridge = startBridge(ctx, ctx, {
    spawn: () => helper.spawn(),
    helperSupported: true,
    helperPath: 'fake-helper',
    assetPath: 'fake-asset',
    ...overrides,
  })
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      const route = routes.get(pathname)
      if (!route) { res.writeHead(404); res.end('not found'); return }
      await route.handler(req, res)
    } catch (err) {
      try { res.writeHead(500); res.end(String(err && err.message)) } catch {}
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const base = 'http://127.0.0.1:' + server.address().port
  return {
    base,
    fetch(url, init) { return fetch(base + String(url), init) },
    async close() {
      try { bridge.dispose() } catch {}
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

const META = { owner: 'owner-one', runId: 'run-one', runStartedAt: 1000, generation: 1 }
function card(id, sessionId, overrides = {}) {
  return {
    id, type: 'done', sessionId: sessionId || id, title: '标题', eyebrow: '运行结束',
    heading: '运行已结束', detail: '详情', actionLabel: '查看会话', demo: false, ...overrides,
  }
}
async function command(host, body) {
  const res = await fetch(host.base + '/plugins/dsh-notify-cards/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...META, ...body }),
  })
  return { status: res.status, body: await res.json() }
}

test('M11 Unicode truncation keeps fields bounded without isolated surrogates or replacement characters', async () => {
  const { normalizeCard } = await bridgeModule
  const emojiAtLimit = 'a'.repeat(178) + '😀' + 'tail'
  const exactly = normalizeCard(card('u1', 's', { title: emojiAtLimit }))
  assert.equal(exactly.title, 'a'.repeat(178) + '😀')
  assert.equal(exactly.title.length, 180)
  const beforeEmoji = normalizeCard(card('u2', 's', { title: 'a'.repeat(179) + '😀tail' }))
  assert.equal(beforeEmoji.title, 'a'.repeat(179), 'does not leave half of the emoji surrogate pair')
  const lots = normalizeCard(card('u3', 's', {
    title: '😀'.repeat(200), detail: '汉😀'.repeat(300), eyebrow: 'e\u0301'.repeat(200),
  }))
  for (const [field, max] of [['title', 180], ['detail', 420], ['eyebrow', 160]]) {
    const value = lots[field]
    assert.ok(value.length <= max, field + ' stays within its UTF-16 budget')
    assert.equal(/[\uD800-\uDFFF]/.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, field + ' has no lone surrogate')
    assert.equal(value.includes('\uFFFD'), false, field + ' has no replacement character')
  }
  // Existing content rules: whitespace/newlines flatten and empty title uses
  // the default; truncation does not rewrite ordinary text.
  const normal = normalizeCard(card('u4', 's', { title: '第一行\n第二行', detail: '  汉 字  ', demo: 'true' }))
  assert.equal(normal.title, '第一行 第二行')
  assert.equal(normal.detail, '汉 字')
  assert.equal(normal.demo, false)
  assert.equal(normalizeCard(card('u5', 's', { title: '' })).title, 'DeepSeek Harness')
})

test('M06/M12 first show is written once; spawn error+close recovers, late old-proc events are ignored', async () => {
  const helper = createFakeHelper('healthy')
  const host = await startHost(helper)
  try {
    const first = await command(host, { type: 'show', card: card('first-1', 'A') })
    assert.equal(first.status, 200)
    assert.equal(first.body.accepted, true)
    await waitFor(() => helper.state.cards.size === 1, 1000, 'first card')
    assert.equal(helper.state.procs.length, 1)
    assert.equal(helper.state.showWrites, 1, 'replay already delivered the first show; no second window')
    assert.equal(helper.state.commands.filter((c) => c.cmd === 'show').length, 1)
  } finally { await host.close() }

  const flaky = createFakeHelper('error-close')
  const h2 = await startHost(flaky)
  try {
    const failed = await command(h2, { type: 'show', card: card('recover-1', 'R') })
    assert.equal(failed.status, 503, 'no helper yet: host must not acknowledge delivery')
    assert.equal(flaky.state.cards.size, 0)
    assert.equal(flaky.state.procs.length, 1)
    assert.equal(flaky.state.procs[0].stdin.destroyedByHost, true)
    // The bridge's scheduled respawn replays the retained desired card.
    await waitFor(() => flaky.state.cards.has('recover-1'), 1800, 'retry card')
    assert.equal(flaky.state.procs.length, 2)
    assert.equal(flaky.state.cards.size, 1)
    // A stale proc emitting close/error again must not tear down the fresh one.
    flaky.state.procs[0].emit('error', new Error('late'))
    flaky.state.procs[0].emit('close', -4058)
    await delay(30)
    const second = await command(h2, { type: 'show', card: card('recover-2', 'S') })
    assert.equal(second.status, 200)
    await waitFor(() => flaky.state.cards.has('recover-2'), 500, 'second card')
    assert.equal(flaky.state.procs.length, 2, 'old proc did not spawn a third helper')
    assert.equal(flaky.state.procs[1].stdin.destroyed, false)
  } finally { await h2.close() }
})

test('M07 immediate exits back off, do not hot-loop, and recover when the helper becomes healthy', { timeout: 12000 }, async () => {
  const helper = createFakeHelper('exit-fast')
  const host = await startHost(helper)
  try {
    const failed = await command(host, { type: 'show', card: card('storm-1', 'T') })
    assert.equal(failed.status, 503)
    await delay(3100)
    assert.ok(helper.state.procs.length >= 2, 'it retries')
    assert.ok(helper.state.procs.length <= 3, 'backoff prevents the old 600ms restart storm; got ' + helper.state.procs.length)
    assert.equal(helper.state.cards.size, 0)
    helper.state.healthy = true
    await waitFor(() => helper.state.cards.has('storm-1'), 3000, 'healthy respawn')
    assert.equal(helper.state.cards.size, 1)
    assert.ok(helper.state.procs.length <= 4)
  } finally { await host.close() }
})

test('t6-F1 real client retries never bypass host respawn backoff; recovery still shows exactly one card', { timeout: 10000 }, async () => {
  const helper = createFakeHelper('exit-fast')
  const host = await startHost(helper)
  let showRequests = 0
  let id = null
  const trackedFetch = (url, init = {}) => {
    try {
      const body = JSON.parse(init.body)
      if (String(url).endsWith('/command') && body && body.type === 'show') {
        showRequests += 1
        id = body.card.id
      }
    } catch {}
    return host.fetch(url, init)
  }
  const h = createHarness({ fetch: trackedFetch })
  try {
    await h.settle()
    await delay(40)
    await h.settle()
    h.addSession('STORM', { title: 'host 退避集成' })
    await h.startTurn('STORM')
    await h.completeTurn('STORM')
    await waitFor(() => showRequests >= 1 && helper.state.procs.length >= 1, 1000, 'initial show attempt')
    assert.ok(id, 'the client selected the reminder card')

    // The first client retry is only 300ms (virtual) away. In the old host it
    // cleared the 500ms respawn timer and spawned immediately at ~35ms real.
    const firstProcCount = helper.state.procs.length
    await pumpClient(h, 3200)
    assert.ok(showRequests >= 2, 'the client really retried the failed show')
    assert.equal(helper.state.procs.length, firstProcCount,
      'a renderer retry must not spawn beside the scheduled host respawn timer')

    // Drive several more retries at virtual time; this fast burst is far
    // shorter than the helper backoff timers, so each old bypass would add a
    // process within tens of milliseconds of the previous one.
    for (let i = 0; i < 6 && showRequests < 5; i++) await pumpClient(h, 3200)
    assert.ok(showRequests >= 5, 'multiple client retries occurred against real host')
    assert.ok(helper.state.procs.length <= 2, 'retries did not cause a spawn storm; got ' + helper.state.procs.length)
    const gaps = helper.state.spawnTimes.slice(1).map((time, i) => time - helper.state.spawnTimes[i])
    for (const gap of gaps) assert.ok(gap >= 400, 'host alone schedules helper spawns with backoff; gap=' + gap + ' gaps=' + JSON.stringify(gaps))
    assert.equal(helper.state.cards.size, 0)

    helper.state.healthy = true
    await waitFor(() => helper.state.cards.has(id), 3000, 'healthy replay of the first reminder')
    assert.equal(helper.state.cards.size, 1, 'exactly one native window after recovery')
    const procsAfterRecovery = helper.state.procs.length
    // Let the next client retry receive the host acknowledgement for the same
    // retained reminder, then prove retries stop instead of creating windows.
    await pumpClient(h, 3200)
    const acknowledgedAt = showRequests
    await pumpClient(h, 3200)
    assert.equal(showRequests, acknowledgedAt, 'the acknowledged reminder stops retrying')
    assert.equal(helper.state.cards.size, 1, 'no duplicate native card after replay and acknowledgement')
    assert.equal(helper.state.procs.length, procsAfterRecovery, 'healthy helper is not restarted by renderer retries')
  } finally {
    try { await h.close() } catch {}
    await host.close()
  }
})

async function pumpClient(h, ms = 300) {
  await h.tick(ms)
  await delay(35)
  await h.settle()
}

test('M05/P01 real client engines + real host + one helper: owner isolation, click routing, close and collapse', { timeout: 12000 }, async () => {
  const helper = createFakeHelper('healthy')
  const host = await startHost(helper)
  const h1 = createHarness({ fetch: (url, init) => host.fetch(url, init) })
  let h2 = null
  try {
    await h1.settle()
    await delay(40)
    await h1.settle()
    h1.addSession('A', { title: '窗口A' })
    await h1.startTurn('A')
    await h1.completeTurn('A')
    await waitFor(() => helper.state.cards.size === 1, 1500, 'A card')
    const a1 = Array.from(helper.state.cards.values())[0]
    assert.equal(a1.card.sessionId, 'A')

    // B starts its own run (reset) but must not clear A's native card.
    h2 = createHarness({ fetch: (url, init) => host.fetch(url, init) })
    await h2.settle()
    await delay(40)
    await h2.settle()
    await delay(30)
    assert.equal(helper.state.cards.has(a1.card.id), true, 'B startup reset is owner-scoped')
    assert.notEqual(h2.window.dshTaskNotify.version, undefined)
    h2.addSession('B', { title: '窗口B' })
    await h2.startTurn('B')
    await h2.completeTurn('B')
    await waitFor(() => helper.state.cards.size === 2, 1500, 'B card')
    const b1 = Array.from(helper.state.cards.values()).find((e) => e.card.sessionId === 'B')
    assert.equal(a1.owner !== b1.owner, true, 'two owner identities')
    assert.match(a1.card.id, /^[A-Za-z0-9_-]{1,64}$/)
    assert.match(b1.card.id, /^[A-Za-z0-9_-]{1,64}$/)
    assert.notEqual(a1.card.id, b1.card.id, 'same local sequence never collides')

    // A second card in A's window is used for the × check, leaving the first
    // card available for the later click/collapse assertions.
    h1.addSession('C', { title: '窗口A关闭测试' })
    await h1.startTurn('C')
    await h1.completeTurn('C')
    await waitFor(() => helper.state.cards.size === 3, 1500, 'C card')
    const c1 = Array.from(helper.state.cards.values()).find((e) => e.card.sessionId === 'C')
    // × on C's card: routed only to A, closes its toast, never navigates or
    // wakes either window.
    helper.event('close', c1.card.id)
    await pumpClient(h2)
    await pumpClient(h1)
    assert.deepEqual(h1.opened, [])
    assert.deepEqual(h2.opened, [])
    assert.equal(h1.focusCalls(), 0)
    assert.equal(h2.focusCalls(), 0)
    assert.equal(helper.state.cards.has(c1.card.id), false)
    assert.equal(helper.state.cards.has(a1.card.id), true)
    assert.equal(helper.state.cards.has(b1.card.id), true)

    // Primary on B belongs to B: focus+open happen only in B.
    helper.event('primary', b1.card.id)
    await pumpClient(h1)
    await pumpClient(h2)
    await waitFor(() => h2.opened.length === 1, 1000, 'B open')
    assert.deepEqual(h1.opened, [])
    assert.deepEqual(h2.opened, ['B'])
    assert.equal(h1.focusCalls(), 0)
    assert.equal(h2.focusCalls(), 1)
    assert.equal(helper.state.cards.has(a1.card.id), true, 'B click never removed A card')

    // P01: returning to/focusing either window folds all native cards through
    // the existing host command; it never deletes or marks them read.
    h1.targetWindow()
    await pumpClient(h1, 0)
    await delay(40)
    assert.equal(a1.collapsed, true)
    const cOwn = helper.state.cards.get(a1.card.id)
    assert.ok(helper.state.commands.some((c) => c.cmd === 'collapseAll' && c.owner === cOwn.owner))
    assert.equal(helper.state.cards.has(a1.card.id), true)
    assert.equal(helper.state.cards.size, 1)

    // Primary on A after returning: only A's renderer gets the owner action.
    helper.event('primary', a1.card.id)
    await pumpClient(h2)
    await pumpClient(h1)
    await waitFor(() => h1.opened.length === 1, 1000, 'A open')
    assert.deepEqual(h1.opened, ['A'])
    assert.deepEqual(h2.opened, ['B'])
    assert.equal(h1.focusCalls(), 1)
    assert.equal(h2.focusCalls(), 1)

    // A fresh card in each window, then B unloads: only B's card disappears.
    h1.addSession('D', { title: '窗口A二卡' })
    await h1.startTurn('D')
    await h1.completeTurn('D')
    await waitFor(() => helper.state.cards.size === 1, 1500, 'D card')
    const dEntry = Array.from(helper.state.cards.values())[0]
    assert.equal(dEntry.card.sessionId, 'D')
    h2.addSession('E', { title: '窗口B二卡' })
    await h2.startTurn('E')
    await h2.completeTurn('E')
    await waitFor(() => helper.state.cards.size === 2, 1500, 'E card')
    const eEntry = Array.from(helper.state.cards.values()).find((e) => e.card.sessionId === 'E')
    await h2.close()
    h2 = null
    await waitFor(() => !helper.state.cards.has(eEntry.card.id), 1500, 'B reset')
    assert.equal(helper.state.cards.has(dEntry.card.id), true, 'A survives B dispose')
    helper.event('primary', dEntry.card.id)
    await pumpClient(h1)
    await waitFor(() => h1.opened.length === 2, 1000, 'D open')
    assert.deepEqual(h1.opened, ['A', 'D'])
  } finally {
    try { await h1.close() } catch {}
    if (h2) { try { await h2.close() } catch {} }
    await host.close()
  }
})

test('V-M05 owner isolation: foreign remove is rejected; reset/collapse stay scoped; legacy events need one owner', async () => {
  const helper = createFakeHelper('healthy')
  const host = await startHost(helper)
  let a = null
  let b = null
  try {
    a = await command(host, { type: 'show', card: card('owner-a-card', 'A') })
    b = await command(host, { type: 'show', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, card: card('owner-b-card', 'B') })
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.equal(helper.state.cards.size, 2)

    // B cannot close A's card by guessing its globally unique id.
    const foreign = await command(host, { type: 'remove', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, id: 'owner-a-card' })
    assert.equal(foreign.status, 400)
    assert.equal(foreign.body.error, 'unknown card')
    assert.deepEqual(helper.state.commands.filter(c => c.cmd === 'remove' && c.id === 'owner-a-card'), [])
    assert.equal(helper.state.cards.has('owner-a-card'), true)
    assert.equal(helper.state.cards.has('owner-b-card'), true)

    // B's own reset removes only B's native card.
    const reset = await command(host, { type: 'reset', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, generation: 2 })
    assert.equal(reset.status, 200)
    assert.equal(helper.state.cards.has('owner-a-card'), true)
    assert.equal(helper.state.cards.has('owner-b-card'), false)

    const again = await command(host, { type: 'show', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, generation: 2, card: card('owner-b-card-2', 'B') })
    assert.equal(again.status, 200)
    const fold = await command(host, { type: 'clearAllCollapsed', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, generation: 2 })
    assert.equal(fold.status, 200)
    assert.equal(helper.state.cards.get('owner-a-card').collapsed, false)
    assert.equal(helper.state.cards.get('owner-b-card-2').collapsed, true)

    // A pre-owner helper image emits no owner. The host accepts such an event
    // only for the single owner that actually holds this live id.
    helper.event('primary', 'owner-a-card', { legacy: true })
    const actionsA = await (await host.fetch('/plugins/dsh-notify-cards/actions?owner=owner-one')).json()
    const actionsB = await (await host.fetch('/plugins/dsh-notify-cards/actions?owner=owner-two')).json()
    assert.deepEqual(actionsA.map(x => [x.type, x.id, x.sessionId]), [['open', 'owner-a-card', 'A']])
    assert.equal(actionsA[0].owner, 'owner-one', 'the action is stamped for the single owning window')
    assert.equal(actionsA[0].runId, 'run-one', 'the action carries the renderer boot identity')
    assert.equal(actionsA[0].generation, 1, 'the action carries the reset generation')
    assert.equal(actionsA[0].seq, 1, 'actions get a monotonic per-owner sequence for replay rejection')
    assert.deepEqual(actionsB, [])
    // A real owner-stamped primary still queues only for its own owner, and the
    // next action keeps the monotonic sequence.
    helper.event('primary', 'owner-b-card-2')
    const actionsB2 = await (await host.fetch('/plugins/dsh-notify-cards/actions?owner=owner-two')).json()
    const actionsA2 = await (await host.fetch('/plugins/dsh-notify-cards/actions?owner=owner-one')).json()
    assert.deepEqual(actionsA2, [])
    assert.equal(actionsB2.length, 1)
    assert.equal(actionsB2[0].owner, 'owner-two')
    assert.equal(actionsB2[0].runId, 'run-two')
    assert.equal(actionsB2[0].generation, 2)
    assert.equal(actionsB2[0].seq, 1, 'each owner has its own monotonic action sequence')
  } finally {
    await host.close()
  }
})

async function actionsOf(host, owner = 'owner-one') {
  const res = await host.fetch('/plugins/dsh-notify-cards/actions?owner=' + encodeURIComponent(owner))
  assert.equal(res.status, 200)
  return res.json()
}

test('t14-B lifecycle: synchronous spawn failure and a missing helper EXE return 503, keep bounded backoff, and stop on dispose', { timeout: 15000 }, async () => {
  const attempts = []
  const thrower = { spawn() { attempts.push(Date.now()); throw new Error('sync spawn EACCES') } }
  const host = await startHost(thrower)
  let afterClose = 0
  try {
    const first = await command(host, { type: 'show', card: card('throw-1', 'S') })
    assert.equal(first.status, 503)
    assert.equal(first.body.accepted, false)
    assert.equal(attempts.length, 1)
    await delay(1700)
    assert.ok(attempts.length >= 2 && attempts.length <= 5, 'sync throws are retried with backoff; attempts=' + attempts.length)
    const second = await command(host, { type: 'show', card: card('throw-1', 'S') })
    assert.equal(second.status, 503)
    for (let i = 1; i < attempts.length; i++) {
      assert.ok(attempts[i] - attempts[i - 1] >= 400, 'no hot respawn loop')
    }
  } finally {
    await host.close()
  }
  afterClose = attempts.length
  await delay(1300)
  assert.equal(attempts.length, afterClose, 'dispose cancels the pending respawn timer')

  // Real child_process spawn against a nonexistent path emits ENOENT asynchronously.
  const missing = path.join(__dirname, 'missing-helper-' + process.pid + '.exe')
  const real = await startHost({}, { spawn: undefined, helperPath: missing })
  try {
    const res = await command(real, { type: 'show', card: card('missing-1', 'M') })
    assert.equal(res.status, 503)
    assert.equal(res.body.accepted, false)
  } finally {
    await real.close()
  }
})

test('t14-B lifecycle: a running helper crash retains desired, failed respawns stay 503, recovery replays once and ignores stale stdout', { timeout: 15000 }, async () => {
  const fake = createFakeHelper('healthy')
  let refuse = false
  let attempts = 0
  const helper = {
    state: fake.state,
    event: fake.event,
    spawn() {
      attempts += 1
      if (refuse) throw new Error('respawn denied')
      return fake.spawn()
    },
  }
  const host = await startHost(helper)
  try {
    const shown = await command(host, { type: 'show', card: card('crash-1', 'R') })
    assert.equal(shown.status, 200)
    assert.equal(attempts, 1)
    const oldProc = fake.state.procs[0]
    refuse = true
    fake.state.cards.clear() // the crashed native process no longer owns its window
    oldProc.exitCode = 1
    oldProc.killed = true // already exited; no live native window from this process
    oldProc.emit('exit', 1)

    // While a respawn is scheduled, renderer show retries get a definite
    // failure and must not spawn synchronously beside it.
    const during = await command(host, { type: 'show', card: card('crash-1', 'R') })
    assert.equal(during.status, 503)
    await delay(1800)
    assert.ok(attempts >= 2 && attempts <= 4, 'failed respawns are scheduled with backoff; attempts=' + attempts)
    assert.equal(fake.state.cards.size, 0)

    refuse = false
    await waitFor(() => fake.state.cards.has('crash-1'), 5000, 'replay after respawn recovery')
    assert.equal(fake.state.cards.size, 1)
    const recovered = fake.state.procs[fake.state.procs.length - 1]
    assert.notEqual(recovered, oldProc)
    assert.equal(fake.state.procs.filter((p) => !p.killed).length, 1, 'only the healthy helper remains')

    // A late line from the dead process must never consume/reopen the new card.
    oldProc.stdout.emit('data', JSON.stringify({ event: 'primary', id: 'crash-1', owner: 'owner-one', sessionId: 'R', demo: false }) + '\n')
    assert.deepEqual(await actionsOf(host), [])
    assert.equal(fake.state.cards.has('crash-1'), true)
    // A duplicate show of the same id is acknowledged idempotently; one native window only.
    const duplicate = await command(host, { type: 'show', card: card('crash-1', 'R') })
    assert.equal(duplicate.status, 200)
    assert.equal(fake.state.cards.size, 1)
    helper.event('primary', 'crash-1')
    const actions = await actionsOf(host)
    assert.deepEqual(actions.map((a) => [a.type, a.id, a.seq]), [['open', 'crash-1', 1]])
  } finally {
    await host.close()
  }
})

test('t14-B lifecycle: dispose cancels an in-flight spawn wait with 503, sends quit/kill, and creates no replacement', { timeout: 10000 }, async () => {
  const helper = createFakeHelper('pending')
  const host = await startHost(helper)
  let settled = false
  let result = null
  try {
    const request = command(host, { type: 'show', card: card('pending-1', 'D') }).then((r) => { settled = true; result = r; return r })
    await waitFor(() => helper.state.procs.length === 1, 1000, 'spawn before ready')
    await delay(30)
    assert.equal(settled, false, 'show waits for the helper ready handshake')
    const proc = helper.state.procs[0]
    await host.close()
    await request
    assert.equal(result.status, 503)
    assert.equal(proc.killed, true, 'dispose quit timer kills the unresponsive helper')
    assert.equal(helper.state.cards.size, 0)
    const count = helper.state.procs.length
    await delay(1100)
    assert.equal(helper.state.procs.length, count, 'no helper is spawned after dispose')
  } finally {
    try { await host.close() } catch {}
  }
})

test('t14-B stdout framing: fragmented/coalesced lines, malformed/unknown/oversized input, and a 105-event action queue cap', { timeout: 12000 }, async () => {
  const helper = createFakeHelper('healthy')
  const host = await startHost(helper)
  try {
    for (const id of ['frame-a', 'frame-b', 'frame-c', 'frame-d']) {
      const res = await command(host, { type: 'show', card: card(id, id) })
      assert.equal(res.status, 200)
    }
    const proc = helper.state.procs[helper.state.procs.length - 1]
    function eventLine(id, name = 'primary', owner = 'owner-one') {
      return JSON.stringify({ event: name, id, owner, sessionId: id, demo: false })
    }
    function removeFromNative(id) {
      const entry = helper.state.cards.get(id)
      assert.ok(entry)
      helper.state.cards.delete(id)
      return entry
    }
    // One event split over three pipes is not consumed before its newline.
    removeFromNative('frame-a')
    const lineA = eventLine('frame-a') + '\n'
    proc.stdout.emit('data', lineA.slice(0, 7))
    proc.stdout.emit('data', lineA.slice(7, 29))
    await delay(15)
    assert.deepEqual(await actionsOf(host), [], 'partial JSON line does not dispatch')
    proc.stdout.emit('data', lineA.slice(29))
    let actions = await actionsOf(host)
    assert.deepEqual(actions.map((a) => [a.type, a.id]), [['open', 'frame-a']])

    // Two events in one chunk (plus CRLF and a blank line) are both parsed in order.
    removeFromNative('frame-b')
    removeFromNative('frame-c')
    proc.stdout.emit('data', eventLine('frame-b', 'close') + '\r\n\r\n' + eventLine('frame-c') + '\n')
    actions = await actionsOf(host)
    assert.deepEqual(actions.map((a) => [a.type, a.id]), [['close', 'frame-b'], ['open', 'frame-c']])

    // Garbage, unknown event types, foreign owners, and an oversized unterminated
    // fragment are ignored; the live card survives and a later valid event works.
    const raw = [
      'not json at all',
      JSON.stringify({ event: 'hello', id: 'frame-d', owner: 'owner-one' }),
      JSON.stringify({ event: 'primary', id: 'frame-d', owner: 'owner-two', sessionId: 'frame-d', demo: false }),
      JSON.stringify({ event: 'primary', id: 'frame-d', owner: 42, sessionId: 'frame-d', demo: false }),
    ].join('\n') + '\n'
    proc.stdout.emit('data', raw)
    proc.stdout.emit('data', 'x'.repeat(70000))
    assert.deepEqual(await actionsOf(host), [])
    assert.equal(helper.state.cards.has('frame-d'), true)
    removeFromNative('frame-d')
    proc.stdout.emit('data', eventLine('frame-d') + '\n')
    proc.stdout.emit('data', eventLine('frame-d') + '\n') // duplicate/late primary
    actions = await actionsOf(host)
    assert.deepEqual(actions.map((a) => [a.type, a.id]), [['open', 'frame-d']], 'duplicate event cannot fabricate a second action')

    // Queue overflow: 105 emitted events in one chunk retain the newest 100,
    // with monotonic host sequence numbers. The helper closes each window.
    const overflowIds = Array.from({ length: 105 }, (_, i) => 'burst-' + i)
    for (const id of overflowIds) {
      const res = await command(host, { type: 'show', card: card(id, id) })
      assert.equal(res.status, 200)
    }
    const burst = overflowIds.map((id) => {
      const entry = removeFromNative(id)
      return JSON.stringify({ event: 'primary', id, owner: entry.owner, sessionId: id, demo: false })
    }).join('\n') + '\n'
    proc.stdout.emit('data', burst)
    actions = await actionsOf(host)
    assert.equal(actions.length, 100, 'action queue is bounded')
    assert.equal(actions[0].id, 'burst-5', 'oldest five actions are dropped')
    assert.equal(actions[99].id, 'burst-104', 'newest action retained')
    assert.deepEqual(actions.map((a) => a.seq), Array.from({ length: 100 }, (_, i) => i + 10), 'sequence stays monotonic across overflow')
    assert.equal(helper.state.cards.size, 0)
    assert.deepEqual(await actionsOf(host), [], 'polling drains the queue once')
  } finally {
    await host.close()
  }
})

test('t14-C protocol: duplicate show is idempotent; stale run/generation, tombstones, mismatched owners and ambiguous legacy events cannot revive or misroute', { timeout: 10000 }, async () => {
  const helper = createFakeHelper('healthy')
  const host = await startHost(helper)
  try {
    const first = await command(host, { type: 'show', card: card('proto-1', 'P') })
    const duplicate = await command(host, { type: 'show', card: card('proto-1', 'P') })
    assert.equal(first.status, 200)
    assert.equal(duplicate.status, 200)
    assert.equal(helper.state.cards.size, 1, 'duplicate show of one id creates one native window')

    const oldRun = await command(host, { type: 'show', runId: 'run-old', runStartedAt: 999, card: card('proto-old', 'P') })
    assert.equal(oldRun.status, 200)
    assert.equal(oldRun.body.stale, true)
    assert.equal(helper.state.cards.has('proto-old'), false)

    // Reset advances the generation and closes only this owner's native cards.
    const reset = await command(host, { type: 'reset', generation: 2 })
    assert.equal(reset.status, 200)
    assert.equal(helper.state.cards.size, 0)
    const oldGen = await command(host, { type: 'show', generation: 1, card: card('proto-1', 'P') })
    assert.equal(oldGen.body.stale, true)
    assert.equal(helper.state.cards.size, 0, 'stale generation cannot resurrect a reset card')

    const second = await command(host, { type: 'show', generation: 2, card: card('proto-2', 'P') })
    assert.equal(second.status, 200)
    assert.equal(helper.state.cards.has('proto-2'), true)
    // A mismatched owner claim cannot consume another owner's live card.
    const proc = helper.state.procs[helper.state.procs.length - 1]
    proc.stdout.emit('data', JSON.stringify({ event: 'primary', id: 'proto-2', owner: 'other-owner', sessionId: 'P', demo: false }) + '\n')
    assert.deepEqual(await actionsOf(host), [])
    assert.equal(helper.state.cards.has('proto-2'), true)

    // A removed id becomes a tombstone: delayed shows of it are acknowledged
    // but ignored, while a new id can still be shown in the same generation.
    const remove = await command(host, { type: 'remove', generation: 2, id: 'proto-2' })
    assert.equal(remove.status, 200)
    assert.equal(helper.state.cards.has('proto-2'), false)
    const ghost = await command(host, { type: 'show', generation: 2, card: card('proto-2', 'P') })
    assert.equal(ghost.status, 200)
    assert.equal(ghost.body.ignored, true)
    assert.equal(helper.state.cards.has('proto-2'), false)
    const fresh = await command(host, { type: 'show', generation: 2, card: card('proto-3', 'P') })
    assert.equal(fresh.status, 200)
    assert.equal(helper.state.cards.has('proto-3'), true)

    // Two owners can legitimately hold the same card id. An ownerless legacy
    // event is then ambiguous and is dropped for both, never "first window".
    const otherOwner = await command(host, { type: 'show', owner: 'owner-two', runId: 'run-two', runStartedAt: 2000, card: card('proto-3', 'P') })
    assert.equal(otherOwner.status, 200)
    proc.stdout.emit('data', JSON.stringify({ event: 'primary', id: 'proto-3', sessionId: 'P', demo: false }) + '\n')
    assert.deepEqual(await actionsOf(host, 'owner-one'), [])
    assert.deepEqual(await actionsOf(host, 'owner-two'), [])
    proc.stdout.emit('data', JSON.stringify({ event: 'primary', id: 'proto-3', owner: 'owner-one', sessionId: 'P', demo: false }) + '\n')
    assert.deepEqual((await actionsOf(host, 'owner-one')).map((a) => [a.type, a.id, a.owner]), [['open', 'proto-3', 'owner-one']])
    assert.deepEqual(await actionsOf(host, 'owner-two'), [])
    const foreignRemove = await command(host, { type: 'remove', generation: 2, id: 'proto-3' }) // owner-one already consumed it; same owner cannot remove twice
    assert.equal(foreignRemove.status, 400)
  } finally {
    await host.close()
  }
})
