/* dsh-notify-cards — host half.
 *
 * Bridges the browser-side reminder engine to a native Windows helper that
 * owns the desktop cards. The helper lives outside Electron's renderer, so a
 * card stays visible when DSH is minimised, unfocused or behind other apps.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-notify-cards'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const HELPER = join(ROOT, 'lib', 'desktop', 'DshNotifyHelper.exe')
const ASSET = join(ROOT, 'assets', 'deepseek-harness.svg')
const COMMAND_PATH = '/plugins/dsh-notify-cards/command'
const ACTIONS_PATH = '/plugins/dsh-notify-cards/actions'

const OWNER_RE = /^[A-Za-z0-9_-]{1,48}$/
const RUN_RE = /^[A-Za-z0-9_-]{1,64}$/
const CARD_ID_RE = /^[A-Za-z0-9_.:-]+$/
const HTTP_HELPER_WAIT_MS = 1500
const RESPAWN_BASE_MS = 500
const RESPAWN_MAX_MS = 30000
const STABLE_RUN_MS = 10000
const MAX_FAILURES = 30

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJson(req, limit = 16384) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    let done = false
    const finish = (value) => { if (!done) { done = true; resolve(value) } }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { finish(null); try { req.destroy() } catch {} ; return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { finish(null) }
    })
    req.on('error', () => finish(null))
  })
}

// The same admission policy AgentTeams uses for its authenticated routes:
// newer DSH hosts pass an admitted peer to the handler, older ones use the
// connection service to reject unauthenticated browser requests.
function guard(ctx, req, peer) {
  if (peer && peer.signal && peer.signal.aborted) return { status: 401, error: 'unauthorized' }
  if (peer && peer.principal && peer.principal.kind !== undefined && peer.principal.kind !== 'owner') {
    return { status: 403, error: 'forbidden' }
  }
  try {
    const connection = ctx.get && ctx.get('connection')
    if (connection && typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req)
      if (rejection === 401 || rejection === 403) {
        return { status: rejection, error: rejection === 401 ? 'unauthorized' : 'forbidden' }
      }
      if (rejection !== undefined) return { status: 503, error: 'connection fence failed' }
      return null
    }
  } catch {}
  // No connection fence and no admitted peer: fail closed for this bridge,
  // which can create top-most windows and focus DSH.
  return peer ? null : { status: 503, error: 'connection fence unavailable' }
}

let segmenter = null
function graphemesOf(value) {
  try {
    if (!segmenter && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    }
    if (segmenter) return Array.from(segmenter.segment(value), (part) => part.segment)
  } catch {}
  return Array.from(value)
}

// Truncate on user-perceived characters (falling back to code points), never
// in the middle of a UTF-16 surrogate pair. The result stays within `max`
// UTF-16 code units and never introduces U+FFFD padding.
function text(value, max) {
  if (value == null) return ''
  const flat = String(value).replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  let out = ''
  for (const unit of graphemesOf(flat)) {
    if (out.length + unit.length > max) break
    out += unit
  }
  return out
}

export function normalizeCard(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = raw.id == null ? '' : String(raw.id)
  const type = raw.type
  if (!id || id.length > 64) return null
  if (type !== 'done' && type !== 'confirm' && type !== 'error') return null
  if (!CARD_ID_RE.test(id)) return null
  return {
    id,
    type,
    sessionId: text(raw.sessionId, 200),
    title: text(raw.title, 180) || 'DeepSeek Harness',
    eyebrow: text(raw.eyebrow, 160),
    heading: text(raw.heading, 180),
    detail: text(raw.detail, 420),
    actionLabel: text(raw.actionLabel, 40),
    demo: raw.demo === true,
  }
}

export function apply(ctx) {
  if (typeof ctx.inject === 'function') {
    // webServer is a service; the plugin object itself is applied before that
    // service is necessarily ready. Cordis re-runs this scope when it appears.
    ctx.inject(['webServer'], (webCtx) => start(webCtx, ctx))
    return
  }
  start(ctx, ctx)
}

function start(ctx, rootCtx) {
  startBridge(ctx, rootCtx)
}

// Exported for isolated lifecycle probes. Production `apply` always uses the
// real child_process/timers; injecting a fake helper lets tests prove retry,
// replay, failure and disposal semantics without creating desktop windows.
export function startBridge(ctx, rootCtx, deps = {}) {
  const server = ctx.webServer || (typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  if (!server || typeof server.register !== 'function') {
    console.warn('[dsh-notify-cards] webServer unavailable; desktop reminders disabled')
    return null
  }

  const spawnFn = deps.spawn || spawn
  const setTimer = deps.setTimeout || setTimeout
  const clearTimer = deps.clearTimeout || clearTimeout
  const now = deps.now || Date.now
  const helperPath = deps.helperPath || HELPER
  const assetPath = deps.assetPath || ASSET
  const helperSupported = deps.helperSupported !== undefined
    ? !!deps.helperSupported
    : (process.platform === 'win32' && existsSync(HELPER))

  let disposed = false
  let child = null
  let childReady = false
  let respawnTimer = null
  let stableTimer = null
  let killTimer = null
  let failures = 0
  const waiters = []
  const states = new Map()
  const prefs = { autoCollapse: true }
  let warnedSpawn = false
  let warnedStderr = false

  function arm(timer) {
    try { if (timer && typeof timer.unref === 'function') timer.unref() } catch {}
    return timer
  }

  function warnSpawn(message) {
    if (warnedSpawn) return
    warnedSpawn = true
    console.warn('[dsh-notify-cards] helper spawn failed:', message)
  }

  function ownerState(owner) {
    return {
      owner,
      runId: null,
      runStartedAt: -Infinity,
      generation: 0,
      actionSeq: 0,
      desired: new Map(),
      actions: [],
      tombstones: new Set(),
      tombstoneOrder: [],
      pendingCollapseAt: null,
      lastCollapseAt: 0,
    }
  }

  function parseMeta(body) {
    if (!body || typeof body !== 'object') return null
    const owner = body.owner
    if (typeof owner !== 'string' || !OWNER_RE.test(owner)) return null
    const runId = body.runId
    if (typeof runId !== 'string' || !RUN_RE.test(runId)) return null
    const runStartedAt = body.runStartedAt
    if (typeof runStartedAt !== 'number' || !Number.isFinite(runStartedAt)) return null
    const generation = body.generation
    if (!Number.isInteger(generation) || generation < 1) return null
    return { owner, runId, runStartedAt, generation }
  }

  function addTombstone(st, id) {
    if (st.tombstones.has(id)) return
    st.tombstones.add(id)
    st.tombstoneOrder.push(id)
    while (st.tombstoneOrder.length > 2000) {
      const old = st.tombstoneOrder.shift()
      st.tombstones.delete(old)
    }
  }

  function adoptRun(st, meta) {
    const oldIds = Array.from(st.desired.keys())
    if (oldIds.length && child && childReady) {
      for (const id of oldIds) writeHelper({ cmd: 'remove', owner: st.owner, id })
    }
    st.desired.clear()
    st.actions = []
    st.tombstones.clear()
    st.tombstoneOrder = []
    st.pendingCollapseAt = null
    st.lastCollapseAt = 0
    st.runId = meta.runId
    st.runStartedAt = meta.runStartedAt
    st.generation = meta.generation
  }

  // Each renderer window owns a stable owner id; each page load is a new run
  // and each reset increments its generation. A command from an older run or
  // generation is ignored, so a delayed show can never resurrect a card that
  // was already reset/disabled/unloaded.
  function ensureOwner(meta, isReset) {
    let st = states.get(meta.owner)
    if (!st) {
      st = ownerState(meta.owner)
      states.set(meta.owner, st)
      st.runId = meta.runId
      st.runStartedAt = meta.runStartedAt
      st.generation = meta.generation
      return { st }
    }
    if (meta.runStartedAt > st.runStartedAt || meta.runId !== st.runId) {
      if (meta.runStartedAt < st.runStartedAt) return { stale: true }
      if (meta.runStartedAt === st.runStartedAt && meta.runId !== st.runId && !isReset) return { stale: true }
      // A newer boot (or a reset racing ahead of its first command) replaces
      // the whole owner namespace and clears anything the old run had shown.
      adoptRun(st, meta)
    }
    if (meta.generation < st.generation) return { stale: true }
    if (meta.generation > st.generation) st.generation = meta.generation
    return { st }
  }

  function writeHelper(message, proc) {
    const target = proc || child
    if (!target || target !== child || !childReady) return false
    const stdin = target.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) return false
    try {
      stdin.write(JSON.stringify(message) + '\n')
      return true
    } catch { return false }
  }

  function emit(event) {
    if (!event || (event.event !== 'primary' && event.event !== 'close')) return
    const id = event.id == null ? '' : String(event.id)
    if (!id) return
    let st
    if (event.owner !== undefined && event.owner !== null) {
      if (typeof event.owner !== 'string') return
      st = states.get(event.owner)
      if (!st || !st.desired.has(id)) return
    } else {
      // Compatibility with an already-running pre-owner helper image. A
      // legacy event has no owner at all, so it may only be accepted when
      // exactly one owner has this live id (and matching payload). Never
      // pick an owner by sessionId or by "first window".
      const candidates = Array.from(states.values()).filter((s) => {
        const e = s.desired.get(id)
        if (!e) return false
        if (event.sessionId !== undefined && String(event.sessionId || '') !== String(e.card.sessionId || '')) return false
        if (event.demo !== undefined && (event.demo === true) !== (e.card.demo === true)) return false
        return true
      })
      if (candidates.length !== 1) return
      st = candidates[0]
    }
    const entry = st.desired.get(id)
    // Only the owner that actually has this live card may consume the action.
    // A stale click after reset/remove is ignored instead of opening something.
    if (!entry) return
    st.desired.delete(id)
    st.actions.push({
      type: event.event === 'primary' ? 'open' : 'close',
      id,
      sessionId: entry.card.sessionId,
      demo: entry.card.demo === true,
      // Route metadata: the renderer accepts actions only for the exact owner,
      // boot and reset generation. This survives local toast removal while
      // rejecting a stale response belonging to an earlier window lifetime.
      owner: st.owner,
      runId: st.runId,
      generation: st.generation,
      seq: ++st.actionSeq,
    })
    if (st.actions.length > 100) st.actions = st.actions.slice(st.actions.length - 100)
  }

  function replay(proc) {
    if (proc !== child || !childReady) return
    writeHelper({ cmd: 'prefs', autoCollapse: prefs.autoCollapse }, proc)
    for (const st of states.values()) {
      const pendingAt = st.pendingCollapseAt
      for (const entry of st.desired.values()) {
        // Only an explicit fold request that arrived while the helper was
        // starting is applied to the replay. Ordinary helper crashes/restarts
        // deliberately do not persist folded state.
        const collapsed = pendingAt != null && entry.createdAt <= pendingAt
        writeHelper({ cmd: 'show', owner: st.owner, card: entry.card, collapsed }, proc)
      }
      if (pendingAt != null) st.pendingCollapseAt = null
    }
  }

  function resolveWaiters(proc, ok) {
    for (const w of Array.from(waiters)) {
      if (w.proc === proc) w.finish(ok)
    }
  }

  function waitForReady(proc, timeout) {
    if (!proc) return Promise.resolve(false)
    if (proc === child && childReady) return Promise.resolve(true)
    return new Promise((resolve) => {
      const w = {
        proc,
        timer: null,
        resolved: false,
        finish(ok) {
          if (w.resolved) return
          w.resolved = true
          if (w.timer) { try { clearTimer(w.timer) } catch {} w.timer = null }
          const at = waiters.indexOf(w)
          if (at !== -1) waiters.splice(at, 1)
          resolve(ok === true)
        },
      }
      w.timer = arm(setTimer(() => w.finish(false), timeout))
      waiters.push(w)
    })
  }

  function hasDesired() {
    for (const st of states.values()) if (st.desired.size > 0) return true
    return false
  }

  function scheduleRespawn() {
    if (disposed || !helperSupported || child || respawnTimer || !hasDesired()) return
    const exponent = Math.max(0, Math.min(failures, MAX_FAILURES) - 1)
    const delay = Math.min(RESPAWN_BASE_MS * Math.pow(2, exponent), RESPAWN_MAX_MS)
    respawnTimer = arm(setTimer(() => {
      respawnTimer = null
      if (disposed || child) return
      spawnChild()
    }, delay))
  }

  function terminate(proc) {
    if (proc !== child) return
    child = null
    childReady = false
    if (stableTimer) { try { clearTimer(stableTimer) } catch {} stableTimer = null }
    resolveWaiters(proc, false)
    try { if (proc.stdin && typeof proc.stdin.destroy === 'function') proc.stdin.destroy() } catch {}
    try {
      if (typeof proc.kill === 'function' && proc.exitCode == null && proc.signalCode == null) proc.kill()
    } catch {}
    failures = Math.min(failures + 1, MAX_FAILURES)
    scheduleRespawn()
  }

  function spawnChild() {
    if (disposed || !helperSupported) return null
    if (child) return child
    // A scheduled retry owns the next spawn. Only its timer may clear the
    // backoff; renderer show retries must never bypass or restart it.
    if (respawnTimer) return null
    let proc
    try {
      proc = spawnFn(helperPath, ['--asset', assetPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      warnSpawn(err && err.message)
      failures = Math.min(failures + 1, MAX_FAILURES)
      scheduleRespawn()
      return null
    }
    if (!proc || typeof proc.on !== 'function') {
      warnSpawn('invalid helper process')
      failures = Math.min(failures + 1, MAX_FAILURES)
      scheduleRespawn()
      return null
    }
    child = proc
    childReady = false
    const current = () => !disposed && child === proc
    let buffer = ''
    if (proc.stdout && typeof proc.stdout.setEncoding === 'function') {
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => {
        if (!current()) return
        buffer += chunk
        let at
        while ((at = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, at).trim()
          buffer = buffer.slice(at + 1)
          if (!line) continue
          try { emit(JSON.parse(line)) } catch {}
        }
        if (buffer.length > 65536) buffer = ''
      })
    }
    if (proc.stderr && typeof proc.stderr.setEncoding === 'function') {
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk) => {
        if (!current()) return
        const line = String(chunk).trim()
        if (line && !warnedStderr) {
          warnedStderr = true
          console.warn('[dsh-notify-cards] helper:', line.slice(0, 500))
        }
      })
    }
    proc.on('spawn', () => {
      if (!current()) return
      childReady = true
      if (stableTimer) { try { clearTimer(stableTimer) } catch {} stableTimer = null }
      // Only a helper that stays alive for a while clears the failure counter.
      // Immediate exit/crash loops therefore keep escalating their backoff.
      stableTimer = arm(setTimer(() => {
        stableTimer = null
        if (current() && childReady) failures = 0
      }, STABLE_RUN_MS))
      try { replay(proc) } catch (err) { warnSpawn(err && err.message) }
      resolveWaiters(proc, true)
    })
    proc.on('error', (err) => {
      if (!current()) return
      warnSpawn(err && err.message)
      terminate(proc)
    })
    const gone = () => { if (current()) terminate(proc) }
    proc.on('exit', gone)
    proc.on('close', gone)
    if (proc.stdin && typeof proc.stdin.on === 'function') {
      proc.stdin.on('error', () => { if (current()) terminate(proc) })
    }
    return proc
  }

  function ensureHelper() {
    if (disposed || !helperSupported) return null
    if (child) return child
    if (respawnTimer) return null
    return spawnChild()
  }

  async function deliverShow(st, entry) {
    const proc = ensureHelper()
    if (!proc) return false
    if (proc === child && childReady) {
      const collapsed = entry.createdAt <= st.lastCollapseAt ||
        (st.pendingCollapseAt != null && entry.createdAt <= st.pendingCollapseAt)
      const ok = writeHelper({ cmd: 'show', owner: st.owner, card: entry.card, collapsed }, proc)
      if (!ok) { terminate(proc); return false }
      return true
    }
    // A freshly spawning helper receives every desired card from replay().
    // Wait for that confirmation (bounded); timeout is a non-2xx so the
    // renderer retries, and same-id shows are idempotent in the helper.
    const ready = await waitForReady(proc, HTTP_HELPER_WAIT_MS)
    return ready && proc === child && childReady
  }

  async function handleCommand(message) {
    const meta = parseMeta(message)
    if (!meta) return { status: 400, body: { ok: false, error: 'bad request' } }
    const type = message.type
    if (type !== 'show' && type !== 'remove' && type !== 'reset' && type !== 'prefs' && type !== 'clearAllCollapsed') {
      return { status: 400, body: { ok: false, error: 'unknown command' } }
    }
    const admitted = ensureOwner(meta, type === 'reset')
    if (admitted.stale) return { status: 200, body: { ok: true, stale: true } }
    const st = admitted.st

    if (type === 'show') {
      const card = normalizeCard(message.card)
      if (!card) return { status: 400, body: { ok: false, error: 'bad card' } }
      if (st.tombstones.has(card.id)) return { status: 200, body: { ok: true, ignored: true } }
      const createdAt = typeof message.createdAt === 'number' && Number.isFinite(message.createdAt)
        ? message.createdAt
        : now()
      const entry = { card, createdAt }
      st.desired.set(card.id, entry)
      if (!helperSupported) {
        return { status: 503, body: { ok: false, accepted: false, error: 'Windows desktop helper unavailable' } }
      }
      const accepted = await deliverShow(st, entry)
      if (!accepted) return { status: 503, body: { ok: false, accepted: false, error: 'desktop helper unavailable' } }
      return { status: 200, body: { ok: true, accepted: true } }
    }

    if (type === 'remove') {
      const id = message.id == null ? '' : String(message.id)
      if (!id) return { status: 400, body: { ok: false, error: 'bad id' } }
      // A renderer may only dismiss cards it owns. Foreign ids (another
      // window's cards, or arbitrary strings) must never reach the shared
      // helper: doing so would close another window's reminder.
      if (!st.desired.has(id) && !st.tombstones.has(id)) {
        return { status: 400, body: { ok: false, error: 'unknown card' } }
      }
      if (st.tombstones.has(id)) return { status: 200, body: { ok: true, ignored: true } }
      st.desired.delete(id)
      addTombstone(st, id)
      if (child && childReady) writeHelper({ cmd: 'remove', owner: st.owner, id })
      return { status: 200, body: { ok: true } }
    }

    if (type === 'reset') {
      const oldIds = Array.from(st.desired.keys())
      st.desired.clear()
      st.actions = []
      st.tombstones.clear()
      st.tombstoneOrder = []
      st.pendingCollapseAt = null
      st.lastCollapseAt = 0
      if (child && childReady) {
        for (const id of oldIds) writeHelper({ cmd: 'remove', owner: st.owner, id })
      }
      return { status: 200, body: { ok: true } }
    }

    if (type === 'prefs') {
      prefs.autoCollapse = message.autoCollapse !== false
      if (!writeHelper({ cmd: 'prefs', autoCollapse: prefs.autoCollapse }) && child && childReady) terminate(child)
      return { status: 200, body: { ok: true } }
    }

    if (type === 'clearAllCollapsed') {
      const at = typeof message.at === 'number' && Number.isFinite(message.at) ? message.at : now()
      st.lastCollapseAt = Math.max(st.lastCollapseAt, at)
      const wrote = writeHelper({ cmd: 'collapseAll', owner: st.owner })
      if (!wrote) {
        st.pendingCollapseAt = Math.max(st.pendingCollapseAt == null ? -Infinity : st.pendingCollapseAt, at)
        if (child && childReady) terminate(child)
      }
      return { status: 200, body: { ok: true } }
    }
    return { status: 400, body: { ok: false, error: 'unknown command' } }
  }

  function register(route) {
    const disposeRoute = server.register({
      ...route,
      auth: 'required',
      async handler(req, res, peer) {
        const denied = guard(rootCtx, req, peer)
        if (denied) { json(res, denied.status, { error: denied.error }); return }
        try { await route.handler(req, res) } catch (err) {
          console.warn('[dsh-notify-cards] route failed:', err && err.message)
          if (!res.headersSent) json(res, 500, { error: 'internal error' })
          else { try { res.end() } catch {} }
        }
      },
    })
    if (typeof disposeRoute === 'function' && !disposed) {
      ctx.effect(() => disposeRoute, 'dsh-notify-cards: ' + route.path)
    }
  }

  register({
    kind: 'exact',
    path: COMMAND_PATH,
    handler(req, res) {
      if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
      readJson(req).then(async (message) => {
        if (!message || typeof message !== 'object') { json(res, 400, { error: 'bad request' }); return }
        const out = await handleCommand(message)
        json(res, out.status, out.body)
      })
    },
  })

  register({
    kind: 'exact',
    path: ACTIONS_PATH,
    handler(req, res) {
      if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
      let owner = null
      try { owner = new URL(req.url || '/', 'http://localhost').searchParams.get('owner') } catch {}
      if (!owner || !OWNER_RE.test(owner)) { json(res, 400, { error: 'owner required' }); return }
      const st = states.get(owner)
      const out = st ? st.actions : []
      if (st) st.actions = []
      json(res, 200, out)
    },
  })

  function dispose() {
    if (disposed) return
    disposed = true
    if (respawnTimer) { try { clearTimer(respawnTimer) } catch {} respawnTimer = null }
    if (stableTimer) { try { clearTimer(stableTimer) } catch {} stableTimer = null }
    if (killTimer) { try { clearTimer(killTimer) } catch {} killTimer = null }
    for (const w of Array.from(waiters)) w.finish(false)
    const proc = child
    child = null
    childReady = false
    states.clear()
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n')
          if (typeof proc.stdin.end === 'function') proc.stdin.end()
        }
      } catch {}
      killTimer = arm(setTimer(() => {
        killTimer = null
        try { if (typeof proc.kill === 'function') proc.kill() } catch {}
      }, 800))
    }
  }

  ctx.effect(() => dispose, 'dsh-notify-cards: desktop helper')
  return { dispose }
}
