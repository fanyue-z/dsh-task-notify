/* dsh-task-notify — browser half.
 *
 * A small reminder engine plus two UI surfaces:
 *   - shell.overlay: in-app reminder cards (done / confirmation / run error)
 *   - settings.general.group.notifications.item: preferences + live previews
 *
 * Plain JS on purpose (no build step): published through __ModuleLoader__.load.
 */
window.__ModuleLoader__.load({
  id: 'dsh-task-notify',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect } = React

    // ------------------------------------------------------------------ i18n

    const lang = (function () {
      try {
        const n = (navigator.language || '').toLowerCase()
        return n.indexOf('zh') === 0 ? 'zh' : 'en'
      } catch (e) {
        return 'zh'
      }
    })()
    const zh = lang === 'zh'
    const L = function (z, e) { return zh ? z : e }

    const TX = {
      app: L('任务提醒', 'Task reminders'),
      brand: 'DeepSeek Harness',
      close: L('关闭提醒', 'Dismiss reminder'),
      read: L('已读', 'Read'),
      readTitle: L('已读：只关闭这条提醒，不会改变 DSH 的已读状态', 'Read: dismiss this reminder only; DSH read state is unchanged'),
      previewBadge: L('预览示例', 'PREVIEW'),
      demoSession: L('示例会话 · 周报数据整理', 'Demo session · Weekly report'),
      done: {
        // P1-2: DSH's public record only carries a boolean `failed`, so a turn
        // can end without an error because it truly completed OR because the
        // user cancelled/blocked/interrupted it. The card therefore stays
        // neutral and never claims the task was completed.
        eyebrow: L('运行结束', 'RUN ENDED'),
        heading: L('运行已结束', 'Run has ended'),
        detail: L('本轮运行已结束，点击查看会话', 'The turn has ended — open the conversation'),
        action: L('查看会话', 'Open conversation'),
        osTitle: L('🟢 运行结束 · DeepSeek Harness', '🟢 Run ended · DeepSeek Harness'),
      },
      error: {
        eyebrow: L('运行异常', 'RUN FAILED'),
        heading: L('运行出现异常', 'Run interrupted or failed'),
        detail: L('执行中断或出错，点击查看详情', 'The run stopped or failed — open to inspect'),
        action: L('查看原因', 'View details'),
        osTitle: L('⚠️ 运行异常 · DeepSeek Harness', '⚠️ Run failed · DeepSeek Harness'),
      },
      confirm: {
        eyebrow: L('需要你确认', 'ACTION REQUIRED'),
        genericHeading: L('需要你确认', 'Your confirmation is needed'),
        genericDetail: L('有新的请求正在等你处理', 'A new request is waiting for you'),
        planHeading: L('方案待你确认', 'Plan waiting for review'),
        planDetail: L('请查看计划并确认或提出修改', 'Review the plan and approve or request changes'),
        questionHeading: L('等你回答问题', 'Waiting for your answer'),
        approvalHeading: L('需要你授权', 'Approval needed'),
        action: L('去确认', 'Review now'),
      },
      teamPlan: {
        eyebrow: L('需要你确认', 'ACTION REQUIRED'),
        heading: L('团队方案待你确认', 'Team plan waiting for review'),
        detail: L('AgentTeams 已暂存计划，请审批或提出修改', 'AgentTeams staged a plan — approve it or request changes'),
        osLabel: L('团队方案待确认', 'Team plan review needed'),
      },
      settings: {
        title: L('任务提醒', 'Task reminders'),
        desc: L(
          '一轮运行结束、需要你确认或运行异常时，用不同样式的弹窗提醒你。AgentTeams 运行期间只提醒需要你确认的事项。',
          'Distinct popups for ended turns, confirmations you need to handle, and failed runs. While AgentTeams is active, only confirmations are surfaced.'
        ),
        system: L('同时发送系统通知', 'Also send a system notification'),
        systemHint: L(
          '当 DSH 不在前台，或你正在看其他会话时，额外弹出一条 Windows 通知（点击可回到会话）。',
          'When DSH is not focused, or you are viewing another conversation, also raise a Windows notification that returns to the session.'
        ),
        sound: L('提示音', 'Play a sound'),
        soundHint: L('三类提醒各有不同的提示音，关闭后仍会显示弹窗。', 'Each reminder type has its own cue. Turning sound off only mutes it.'),
        preview: L('预览三类提醒', 'Preview the three reminders'),
        previewHint: L(
          '点击可单独预览样式和提示音；开启系统通知后会同时弹出一条示例系统通知。',
          'Click a type to preview its look and sound. With system notifications on, an example Windows notification is sent too.'
        ),
        allow: L('允许系统通知', 'Allow system notifications'),
        denied: L(
          '系统通知权限已被拒绝，可在系统「通知」设置中为「DeepSeek」开启。',
          'System notifications are blocked. Enable them for “DeepSeek” in your system notification settings.'
        ),
        unavailable: L('当前环境不支持系统通知，仅显示应用内提醒。', 'System notifications are not available here; in-app reminders still work.'),
        previewDone: L('结束', 'Ended'),
        previewConfirm: L('待确认', 'Action'),
        previewError: L('异常', 'Error'),
      },
    }

    // ------------------------------------------------------- preferences/store

    const PREFS_KEY = 'dsh-task-notify.prefs.v1'

    function loadPrefs() {
      try {
        const raw = localStorage.getItem(PREFS_KEY)
        if (raw) {
          const p = JSON.parse(raw)
          return { enabled: p.enabled !== false, system: p.system !== false, sound: p.sound !== false }
        }
      } catch (e) {}
      return { enabled: true, system: true, sound: true }
    }

    let prefs = loadPrefs()

    function savePrefs() {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch (e) {}
    }

    function currentPermission() {
      try { return typeof Notification === 'undefined' ? 'unavailable' : Notification.permission } catch (e) { return 'unavailable' }
    }

    let toasts = []
    let nextId = 1
    let perm = currentPermission()
    let snap = { toasts: toasts.slice(), prefs: { enabled: prefs.enabled, system: prefs.system, sound: prefs.sound }, perm: perm }
    const listeners = new Set()

    function publish() {
      snap = { toasts: toasts.slice(), prefs: { enabled: prefs.enabled, system: prefs.system, sound: prefs.sound }, perm: perm }
      for (const l of Array.from(listeners)) {
        try { l() } catch (e) {}
      }
    }

    function useStore() {
      const pair = useState(snap)
      const s = pair[0]
      const setS = pair[1]
      useEffect(function () {
        const l = function () { setS(snap) }
        listeners.add(l)
        setS(snap)
        return function () { listeners.delete(l) }
      }, [])
      return s
    }

    function setPref(key, value) {
      if (key !== 'enabled' && key !== 'system' && key !== 'sound') return
      prefs[key] = !!value
      savePrefs()
      if (key === 'system' && value) perm = currentPermission()
      publish()
    }

    function askPermission() {
      try {
        if (typeof Notification === 'undefined') return
        const done = function () { perm = currentPermission(); publish() }
        const res = Notification.requestPermission(done)
        if (res && typeof res.then === 'function') res.then(done).catch(done)
      } catch (e) {}
    }

    // -------------------------------------------------------- session helpers

    let boundSessions = null
    let boundOpen = null

    function openSession(id) {
      if (!id || !boundOpen) return
      try { boundOpen(id) } catch (e) { console.warn('[dsh-task-notify] openSession failed', e) }
    }

    function labelOf(row, fallbackId) {
      if (row) {
        const t = row.displayTitle || row.title
        if (typeof t === 'string' && t.trim()) return t
      }
      return fallbackId ? String(fallbackId).slice(0, 8) : TX.app
    }

    function isViewingFocused(sessionId) {
      try {
        if (typeof document === 'undefined') return false
        if (document.visibilityState !== 'visible' || !document.hasFocus()) return false
        if (!boundSessions || !boundSessions.list) return false
        const sessions = boundSessions.list.getSnapshot()
        if (!sessions || !sessions.byId) return false
        let current = null
        const ids = Object.keys(sessions.byId)
        for (let i = 0; i < ids.length; i++) {
          const row = sessions.byId[ids[i]]
          if (row && row.retainedBy && row.retainedBy.mainView > 0) { current = row.id || ids[i]; break }
        }
        return current === sessionId
      } catch (e) {
        return false
      }
    }

    function truncate(v, n) {
      const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim()
      return s.length > n ? s.slice(0, n - 1) + '…' : s
    }

    function displayReason(p) {
      const dr = p.displayReason
      if (!dr) return ''
      if (typeof dr === 'string') return dr
      return dr[lang] || dr.zh || dr.en || ''
    }

    function pendingText(p) {
      const generic = {
        eyebrow: TX.confirm.eyebrow,
        heading: TX.confirm.genericHeading,
        detail: TX.confirm.genericDetail,
        osLabel: L('需要你确认', 'Action required'),
      }
      if (!p) return generic
      if (p.kind === 'approval') {
        const parts = []
        if (p.toolName) parts.push(String(p.toolName))
        const r = displayReason(p) || (typeof p.reason === 'string' ? p.reason : '')
        if (r) parts.push(truncate(r, 140))
        return {
          eyebrow: TX.confirm.eyebrow,
          heading: TX.confirm.approvalHeading,
          detail: parts.join(' · ') || TX.confirm.genericDetail,
          osLabel: L('需要授权', 'Approval needed'),
        }
      }
      if (p.kind === 'plan-review') {
        return {
          eyebrow: TX.confirm.eyebrow,
          heading: TX.confirm.planHeading,
          detail: TX.confirm.planDetail,
          osLabel: L('方案待确认', 'Plan approval needed'),
        }
      }
      if (p.kind === 'question') {
        const qs = Array.isArray(p.questions) ? p.questions : []
        const q0 = qs[0] || {}
        const qt = q0.question || q0.text || q0.prompt || q0.header || ''
        let detail = qt ? truncate(qt, 120) : TX.confirm.genericDetail
        if (qs.length > 1) detail += L('（共 ' + qs.length + ' 个问题）', ' (' + qs.length + ' questions)')
        return {
          eyebrow: TX.confirm.eyebrow,
          heading: TX.confirm.questionHeading,
          detail: detail,
          osLabel: L('需要回答', 'Answer needed'),
        }
      }
      return generic
    }

    // ---------------------------------------------------------------- sounds

    let audioCtx = null

    function getAudio() {
      try {
        if (!audioCtx) {
          const AC = window.AudioContext || window.webkitAudioContext
          if (!AC) return null
          audioCtx = new AC()
        }
        return audioCtx
      } catch (e) {
        return null
      }
    }

    function tone(ac, opt) {
      const t0 = opt.at
      const osc = ac.createOscillator()
      const g = ac.createGain()
      osc.type = opt.type || 'sine'
      osc.frequency.setValueAtTime(opt.from, t0)
      if (opt.to && opt.to !== opt.from) osc.frequency.exponentialRampToValueAtTime(opt.to, t0 + opt.dur)
      g.gain.setValueAtTime(0.0001, t0)
      g.gain.exponentialRampToValueAtTime(opt.gain || 0.05, t0 + (opt.attack || 0.012))
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + opt.dur)
      osc.connect(g)
      g.connect(ac.destination)
      osc.start(t0)
      osc.stop(t0 + opt.dur + 0.04)
    }

    function scheduleSound(ac, type) {
      const t = ac.currentTime + 0.03
      if (type === 'done') {
        // Two rising bell notes (E6 → A6) with soft upper sparkles.
        tone(ac, { at: t, from: 1318.51, to: 1318.51, dur: 0.55, type: 'sine', gain: 0.08, attack: 0.008 })
        tone(ac, { at: t, from: 2637.02, to: 2637.02, dur: 0.28, type: 'sine', gain: 0.018, attack: 0.008 })
        tone(ac, { at: t + 0.15, from: 1760, to: 1760, dur: 0.8, type: 'sine', gain: 0.07, attack: 0.008 })
        tone(ac, { at: t + 0.15, from: 3520, to: 3520, dur: 0.35, type: 'sine', gain: 0.014, attack: 0.008 })
      } else if (type === 'confirm') {
        // Warm marimba "ding-dong, ding-dong" — asks for an answer.
        const note = function (at, f) {
          tone(ac, { at: at, from: f, to: f, dur: 0.32, type: 'triangle', gain: 0.085, attack: 0.006 })
          tone(ac, { at: at, from: f * 4, to: f * 4, dur: 0.1, type: 'sine', gain: 0.02, attack: 0.004 })
        }
        note(t, 659.25)
        note(t + 0.17, 880)
        note(t + 0.5, 659.25)
        note(t + 0.67, 880)
      } else {
        // Low descending two-tone buzzer — something went wrong.
        tone(ac, { at: t, from: 246.94, to: 196, dur: 0.28, type: 'sawtooth', gain: 0.045, attack: 0.01 })
        tone(ac, { at: t, from: 123.47, to: 98, dur: 0.28, type: 'square', gain: 0.025, attack: 0.01 })
        tone(ac, { at: t + 0.34, from: 196, to: 146.83, dur: 0.5, type: 'sawtooth', gain: 0.05, attack: 0.01 })
        tone(ac, { at: t + 0.34, from: 98, to: 73.42, dur: 0.5, type: 'square', gain: 0.028, attack: 0.01 })
      }
    }

    function playSound(type) {
      if (!prefs.sound) return
      try {
        const ac = getAudio()
        if (!ac) return
        if (ac.state === 'suspended') {
          const p = ac.resume()
          if (p && typeof p.then === 'function') p.then(function () { scheduleSound(ac, type) }).catch(function () {})
        } else {
          scheduleSound(ac, type)
        }
      } catch (e) {}
    }

    // --------------------------------------------------- system notifications

    function safeClose(n) {
      try { if (n && typeof n.close === 'function') n.close() } catch (e) {}
    }

    function fireSystem(opts) {
      try {
        if (!prefs.system) return null
        if (typeof Notification === 'undefined') return null
        if (Notification.permission === 'granted') {
          let n
          try {
            n = new Notification(opts.title, { body: opts.body, tag: opts.tag, silent: true })
          } catch (e) {
            return null
          }
          try {
            n.onclick = function () {
              try { window.focus() } catch (e) {}
              try { if (opts.onClick) opts.onClick() } catch (e) {}
              safeClose(n)
            }
          } catch (e) {}
          return n
        }
        if (Notification.permission === 'default' && opts.allowRequest !== false) {
          let p
          try { p = Notification.requestPermission() } catch (e) { p = null }
          if (p && typeof p.then === 'function') {
            p.then(function (result) {
              perm = currentPermission()
              publish()
              // P2-2: a permission grant that arrives late must not resurrect
              // notifications for reminders the user already read/dismissed,
              // or fire after dispose() emptied the reminder store.
              if (result === 'granted' && prefs.system && (!opts.alive || opts.alive())) {
                const n = fireSystem(Object.assign({}, opts, { allowRequest: false }))
                if (n && opts.onNotif) { try { opts.onNotif(n) } catch (e) {} }
              }
            }).catch(function () {})
          }
        }
      } catch (e) {}
      return null
    }

    // ------------------------------------------------------------ toast store

    function removeToast(id) {
      let found = null
      const keep = []
      for (const t of toasts) {
        if (t.id === id) found = t
        else keep.push(t)
      }
      if (!found) return
      toasts = keep
      safeClose(found.notif)
      publish()
    }

    function addToast(spec) {
      const type = spec.type
      const dup = []
      for (const t of toasts) {
        if (spec.demo) {
          if (t.demo && t.type === type) dup.push(t)
        } else if (type === 'confirm') {
          if (!t.demo && t.type === 'confirm' && t.sessionId === spec.sessionId && (t.source || null) === (spec.source || null)) dup.push(t)
        } else if (!t.demo && t.type === type && t.sessionId === spec.sessionId && sameTurnKey(t.turnKey, spec.turnKey)) {
          // P2-1: dedupe within one turn only. A NEW turn of the same session
          // and kind must add its own card instead of silently replacing a
          // still-visible reminder of an older turn.
          dup.push(t)
        }
      }
      if (dup.length) {
        toasts = toasts.filter(function (t) { return dup.indexOf(t) === -1 })
        for (const d of dup) safeClose(d.notif)
      }
      const toast = Object.assign({}, spec, {
        id: nextId++,
        // Every reminder waits for the user. There is no countdown or auto-close.
        sticky: true,
        ttl: null,
        remainingMs: 0,
        createdAt: Date.now(),
        notif: null,
      })
      toasts.push(toast)
      publish()
      return toast
    }

    function sameTurnKey(a, b) {
      if (a == null || b == null) return true
      return String(a) === String(b)
    }

    function pushReminder(kind, opts) {
      if (!prefs.enabled) return null
      const toast = addToast({
        type: kind,
        sessionId: opts.sessionId || null,
        title: opts.title,
        heading: opts.heading,
        detail: opts.detail,
        eyebrow: opts.eyebrow,
        actionLabel: opts.actionLabel,
        demo: !!opts.demo,
        source: opts.source || null,
        requestKey: opts.requestKey || null,
        turnKey: opts.turnKey || null,
      })
      const displayOnOs = prefs.system && (opts.forceSystem || !isViewingFocused(opts.sessionId))
      const tag = opts.tag || ('dtn-' + kind + '-' + (opts.sessionId || 'demo') + (opts.turnKey != null ? '-' + opts.turnKey : ''))
      if (displayOnOs) {
        // P2-2: liveness of this specific reminder. The deferred permission
        // callback re-checks it, so a read/dismissed card or a disposed engine
        // can no longer send the OS notification.
        const toastId = toast.id
        const n = fireSystem({
          title: opts.osTitle,
          body: opts.osBody,
          tag: tag,
          alive: function () {
            return toasts.some(function (t) { return t.id === toastId })
          },
          onClick: function () {
            removeToast(toast.id)
            if (opts.sessionId) openSession(opts.sessionId)
          },
          onNotif: function (got) { toast.notif = got },
        })
        if (n) toast.notif = n
      }
      playSound(kind)
      return toast
    }

    function announceCompletion(sessionId, row, failed, turn) {
      if (!prefs.enabled) return
      const session = labelOf(row, sessionId)
      // P2-1: key the reminder by turn so repeated completions/errors of
      // different turns coexist instead of replacing each other. Non-positive
      // or unknown turn numbers fall back to the legacy single-card behavior.
      const turnKey = typeof turn === 'number' && turn > 0 ? turn : null
      if (failed) {
        pushReminder('error', {
          sessionId: sessionId,
          title: session,
          eyebrow: TX.error.eyebrow,
          heading: TX.error.heading,
          detail: TX.error.detail,
          actionLabel: TX.error.action,
          osTitle: TX.error.osTitle,
          osBody: session + L(' · 运行中断或出错，点击查看。', ' · the run stopped or failed. Click to inspect.'),
          turnKey: turnKey,
        })
      } else {
        pushReminder('done', {
          sessionId: sessionId,
          title: session,
          eyebrow: TX.done.eyebrow,
          heading: TX.done.heading,
          detail: TX.done.detail,
          actionLabel: TX.done.action,
          osTitle: TX.done.osTitle,
          osBody: session + L(' · 运行已结束，点击查看。', ' · the run has ended. Click to view.'),
          turnKey: turnKey,
        })
      }
    }

    function announceConfirm(sessionId, row, pending) {
      if (!prefs.enabled) return
      const info = pendingText(pending)
      const session = labelOf(row, sessionId)
      pushReminder('confirm', {
        sessionId: sessionId,
        title: session,
        eyebrow: info.eyebrow,
        heading: info.heading,
        detail: info.detail,
        actionLabel: TX.confirm.action,
        osTitle: '⏳ ' + info.osLabel + ' · DeepSeek Harness',
        osBody: session + ' — ' + info.detail,
        // P1-1: carrying the request key on the card lets the startup/reconnect
        // baseline skip re-announcing a confirmation card already on screen.
        requestKey: pending && pending.key != null ? String(pending.key) : null,
        tag: 'dtn-confirm-' + sessionId,
      })
    }

    function announceTeamPlan(sessionId, row, team) {
      if (!prefs.enabled) return
      const session = labelOf(row, sessionId)
      pushReminder('confirm', {
        sessionId: sessionId,
        source: 'team',
        title: session,
        eyebrow: TX.teamPlan.eyebrow,
        heading: TX.teamPlan.heading,
        detail: TX.teamPlan.detail,
        actionLabel: TX.confirm.action,
        osTitle: '⏳ ' + TX.teamPlan.osLabel + ' · DeepSeek Harness',
        osBody: session + ' — ' + TX.teamPlan.detail,
        tag: 'dtn-team-confirm-' + sessionId,
      })
    }

    function clearConfirm(sessionId, source) {
      const src = source || null
      const gone = toasts.filter(function (t) {
        return t.type === 'confirm' && !t.demo && t.sessionId === sessionId && (t.source || null) === src
      })
      if (!gone.length) return
      toasts = toasts.filter(function (t) { return gone.indexOf(t) === -1 })
      for (const g of gone) safeClose(g.notif)
      publish()
    }

    function primaryAction(t) {
      removeToast(t.id)
      if (t.sessionId && !t.demo) openSession(t.sessionId)
    }

    function preview(type) {
      if (!prefs.enabled) return
      if (type !== 'done' && type !== 'confirm' && type !== 'error') return
      const demo = TX.demoSession
      let spec
      if (type === 'done') {
        spec = {
          eyebrow: TX.done.eyebrow,
          heading: TX.done.heading,
          detail: TX.done.detail,
          actionLabel: TX.done.action,
          osTitle: TX.done.osTitle,
          osBody: demo + L(' · 运行已结束，点击查看。', ' · the run has ended. Click to view.'),
        }
      } else if (type === 'error') {
        spec = {
          eyebrow: TX.error.eyebrow,
          heading: TX.error.heading,
          detail: TX.error.detail,
          actionLabel: TX.error.action,
          osTitle: TX.error.osTitle,
          osBody: demo + L(' · 运行中断或出错，点击查看。', ' · the run stopped or failed. Click to inspect.'),
        }
      } else {
        const info = pendingText({
          kind: 'approval',
          toolName: 'bash',
          displayReason: { zh: '请求执行命令：生成周报汇总', en: 'Run command: summarize weekly report' },
        })
        spec = {
          eyebrow: info.eyebrow,
          heading: info.heading,
          detail: info.detail,
          actionLabel: TX.confirm.action,
          osTitle: '⏳ ' + info.osLabel + ' · DeepSeek Harness',
          osBody: demo + ' — ' + info.detail,
        }
      }
      pushReminder(type, Object.assign({
        demo: true,
        forceSystem: true,
        sessionId: null,
        title: demo,
        tag: 'dtn-preview-' + type,
      }, spec))
    }

    // ----------------------------------------------------------------- styles

    // Official DeepSeek Harness whale mark (from the DSH web favicon), inlined as a CSS mask
    // so the reminder UI can tint it with the host theme without an extra asset request.
    const BRAND_MASK = 'url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHhtbG5zOnhsaW5rPSJodHRwOi8vd3d3LnczLm9yZy8xOTk5L3hsaW5rIiB3aWR0aD0iNTAuMDAwMDAwIiBoZWlnaHQ9IjUwLjAwMDAwMCIgdmlld0JveD0iMCAwIDUwIDUwIiBmaWxsPSJub25lIj4KCTxwYXRoIGlkPSJwYXRoIiBkPSJNNDguODM1NCAxMC4wNDc5QzQ4LjMyMzIgOS43OTE5OSA0OC4xMDI1IDEwLjI3OTggNDcuODAzMiAxMC41Mjc4QzQ3LjcwMDcgMTAuNjA3OSA0Ny42MTQzIDEwLjcxMTkgNDcuNTI3MyAxMC44MDc2QzQ2Ljc3OTMgMTEuNjI0IDQ1LjkwNDggMTIuMTU5NyA0NC43NjIyIDEyLjA5NTdDNDMuMDkyMyAxMiA0MS42NjYgMTIuNTM1NiA0MC40MDU4IDEzLjgzOThDNDAuMTM3NyAxMi4yMzE5IDM5LjI0NzYgMTEuMjcyIDM3Ljg5MjYgMTAuNjU1OEMzNy4xODM2IDEwLjMzNTkgMzYuNDY2OCAxMC4wMTU2IDM1Ljk3MDIgOS4zMTk4MkMzNS42MjM1IDguODIzNzMgMzUuNTI5MyA4LjI3MTk3IDM1LjM1NiA3LjcyNzU0QzM1LjI0NTYgNy4zOTk5IDM1LjEzNTMgNy4wNjM5NiAzNC43NjUxIDcuMDA3ODFDMzQuMzYzMyA2Ljk0Mzg1IDM0LjIwNTYgNy4yODc2IDM0LjA0NzkgNy41NzU2OEMzMy40MTggOC43NTE5NSAzMy4xNzMzIDEwLjA0NzkgMzMuMTk3MyAxMS4zNTk5QzMzLjI1MjQgMTQuMzEyIDM0LjQ3MzYgMTYuNjY0MSAzNi44OTk5IDE4LjMzNTlDMzcuMTc1OCAxOC41Mjc4IDM3LjI0NjYgMTguNzE5NyAzNy4xNTk3IDE5QzM2Ljk5NDYgMTkuNTc1NyAzNi43OTc0IDIwLjEzNTcgMzYuNjI0IDIwLjcxMTlDMzYuNTEzNyAyMS4wODAxIDM2LjM0ODYgMjEuMTU5NyAzNS45NjI0IDIxQzM0LjYzMDkgMjAuNDMyMSAzMy40ODEgMTkuNTkxOCAzMi40NjQ0IDE4LjU3NTdDMzAuNzM5MyAxNi44NzIxIDI5LjE3OTIgMTQuOTkxNyAyNy4yMzM0IDEzLjUyQzI2Ljc3NjQgMTMuMTc1OCAyNi4zMTkzIDEyLjg1NiAyNS44NDY3IDEyLjU1MThDMjMuODYxOCAxMC41ODQgMjYuMTA2OSA4Ljk2Nzc3IDI2LjYyNyA4Ljc3NTg4QzI3LjE3MDQgOC41NzU2OCAyNi44MTU5IDcuODg3NyAyNS4wNTkxIDcuODk2QzIzLjMwMjIgNy45MDM4MSAyMS42OTUzIDguNTAzOTEgMTkuNjQ3IDkuMzAzNzFDMTkuMzQ3NyA5LjQyMzgzIDE5LjAzMjIgOS41MTE3MiAxOC43MDk1IDkuNTgzOThDMTYuODUwMSA5LjIyMzYzIDE0LjkxOTkgOS4xNDM1NSAxMi45MDMzIDkuMzc1OThDOS4xMDU5NiA5LjgwNzYyIDYuMDcyNzUgMTEuNjM5NiAzLjg0MzI2IDE0Ljc2ODFDMS4xNjQ1NSAxOC41Mjc4IDAuNTM0MTggMjIuNzk5OCAxLjMwNjY0IDI3LjI1NTlDMi4xMTc2OCAzMS45NTIxIDQuNDY1ODIgMzUuODM5OCA4LjA3MzczIDM4Ljg3OTlDMTEuODE1OSA0Mi4wMzIyIDE2LjEyNTUgNDMuNTc2MiAyMS4wNDEgNDMuMjgwM0MyNC4wMjY5IDQzLjEwNCAyNy4zNTE2IDQyLjY5NjMgMzEuMTAxNiAzOS40NTYxQzMyLjA0NjkgMzkuOTM2IDMzLjAzOTYgNDAuMTI3OSAzNC42ODYgNDAuMjcyQzM1Ljk1NDYgNDAuMzkyMSAzNy4xNzU4IDQwLjIwOCAzOC4xMjExIDQwLjAwNzhDMzkuNjAyMSAzOS42ODggMzkuNDk5NSAzOC4yODgxIDM4Ljk2MzkgMzguMDMyMkMzNC42MjMgMzUuOTY3OCAzNS41NzYyIDM2LjgwODEgMzQuNzEgMzYuMTI3OUMzNi45MTU1IDMzLjQ2MzkgNDAuMjQwMiAzMC42OTU4IDQxLjU0IDIxLjcyOEM0MS42NDI2IDIxLjAxNjEgNDEuNTU1NyAyMC41Njc5IDQxLjU0IDE5Ljk5MTdDNDEuNTMyMiAxOS42Mzk2IDQxLjYxMDggMTkuNTAzOSA0Mi4wMDQ5IDE5LjQ2MzlDNDMuMDkyMyAxOS4zMzU5IDQ0LjE0NzkgMTkuMDMxNyA0NS4xMTY3IDE4LjQ4NzhDNDcuOTI5MiAxNi45MTk5IDQ5LjA2NCAxNC4zNDM4IDQ5LjMzMTUgMTEuMjU1OUM0OS4zNzExIDEwLjc4MzcgNDkuMzIzNyAxMC4yOTU5IDQ4LjgzNTQgMTAuMDQ3OVpNMjQuMzI2MiAzNy44Mzk4QzIwLjExOTYgMzQuNDYzOSAxOC4wNzkxIDMzLjM1MjEgMTcuMjM1OCAzMy4zOTk5QzE2LjQ0ODIgMzMuNDQ4MiAxNi41ODk4IDM0LjM2ODIgMTYuNzYzMiAzNC45Njc4QzE2Ljk0NDMgMzUuNTYwMSAxNy4xODEyIDM1Ljk2ODMgMTcuNTExNyAzNi40ODc4QzE3Ljc0MDIgMzYuODMyIDE3Ljg5NzkgMzcuMzQ0MiAxNy4yODMyIDM3LjcyOEMxNS45MjgyIDM4LjU4NCAxMy41NzI4IDM3LjQzOTkgMTMuNDYyNCAzNy4zODM4QzEwLjcyMDcgMzUuNzM1OCA4LjQyODIyIDMzLjU2MDEgNi44MTM0OCAzMC41ODRDNS4yNTM0MiAyNy43MTk3IDQuMzQ3NjYgMjQuNjQ3OSA0LjE5Nzc1IDIxLjM2NzdDNC4xNTgyIDIwLjU3NTcgNC4zODY3MiAyMC4yOTU5IDUuMTU4NjkgMjAuMTUxOUM2LjE3NTI5IDE5Ljk2IDcuMjIzMTQgMTkuOTE5OSA4LjIzOTI2IDIwLjA3MThDMTIuNTMyNyAyMC43MTE5IDE2LjE4ODUgMjIuNjcxOSAxOS4yNTI5IDI1Ljc3NTlDMjEuMDAyIDI3LjU0MzkgMjIuMzI1MiAyOS42NTU4IDIzLjY4ODUgMzEuNzIwMkMyNS4xMzc3IDMzLjkxMjEgMjYuNjk3OCAzNiAyOC42ODMxIDM3LjcxMTlDMjkuMzg0MyAzOC4zMTIgMjkuOTQzNCAzOC43NjgxIDMwLjQ3OSAzOS4xMDRDMjguODY0MyAzOS4yODgxIDI2LjE2OTkgMzkuMzI4MSAyNC4zMjYyIDM3LjgzOThaTTI2LjM0MzMgMjQuNjAwMUMyNi4zNDMzIDI0LjI0OCAyNi42MTkxIDIzLjk2NzggMjYuOTY1OCAyMy45Njc4QzI3LjA0NDQgMjMuOTY3OCAyNy4xMTUyIDIzLjk4MzkgMjcuMTc4MiAyNC4wMDc4QzI3LjI2NTEgMjQuMDQgMjcuMzQzOCAyNC4wODc5IDI3LjQwNjcgMjQuMTYwMkMyNy41MTcxIDI0LjI3MiAyNy41ODAxIDI0LjQzMjEgMjcuNTgwMSAyNC42MDAxQzI3LjU4MDEgMjQuOTUyMSAyNy4zMDQyIDI1LjIzMTkgMjYuOTU3NSAyNS4yMzE5QzI2LjYxMDggMjUuMjMxOSAyNi4zNDMzIDI0Ljk1MjEgMjYuMzQzMyAyNC42MDAxWk0zMi42MDY0IDI3Ljg3OTlDMzIuMjA0NiAyOC4wNDc5IDMxLjgwMjcgMjguMTkxOSAzMS40MTY1IDI4LjIwOEMzMC44MTc5IDI4LjIzOTcgMzAuMTY0MSAyNy45OTIyIDI5LjgwOTYgMjcuNjg4QzI5LjI1ODMgMjcuMjE1OCAyOC44NjQzIDI2Ljk1MjEgMjguNjk4NyAyNi4xMjc5QzI4LjYyNzkgMjUuNzc1OSAyOC42Njc1IDI1LjIzMTkgMjguNzMwNSAyNC45MTk5QzI4Ljg3MjEgMjQuMjQ4IDI4LjcxNDQgMjMuODE1OSAyOC4yNDk1IDIzLjQyMzhDMjcuODcxNiAyMy4xMDQgMjcuMzkxMSAyMy4wMTYxIDI2Ljg2MzMgMjMuMDE2MUMyNi42NjYgMjMuMDE2MSAyNi40ODQ5IDIyLjkyNzcgMjYuMzUxMSAyMi44NTZDMjYuMTMwNCAyMi43NDQxIDI1Ljk0OTIgMjIuNDYzOSAyNi4xMjI2IDIyLjEyMDFDMjYuMTc3NyAyMi4wMDc4IDI2LjQ0NTggMjEuNzM1OCAyNi41MDg4IDIxLjY4OEMyNy4yMjU2IDIxLjI3MiAyOC4wNTI3IDIxLjQwNzcgMjguODE2OSAyMS43MTk3QzI5LjUyNTkgMjIuMDE2MSAzMC4wNjE1IDIyLjU2MDEgMzAuODM0IDIzLjMyODFDMzEuNjIxNiAyNC4yNTU5IDMxLjc2MzIgMjQuNTExNyAzMi4yMTI0IDI1LjIwOEMzMi41NjY5IDI1Ljc1MiAzMi44OTAxIDI2LjMxMiAzMy4xMTA0IDI2Ljk1MjFDMzMuMjQ0NiAyNy4zNTIxIDMzLjA3MTMgMjcuNjgwMiAzMi42MDY0IDI3Ljg3OTlaIiBmaWxsPSIjMDAwIiBmaWxsLW9wYWNpdHk9IjEuMDAwMDAwIiBmaWxsLXJ1bGU9Im5vbnplcm8iLz4KPC9zdmc+Cg==")'

    const OVERLAY_CSS = `
      .dtn-layer{position:fixed;inset:0;z-index:1000;pointer-events:none;font-family:inherit;font-size:13px;line-height:1.45;text-align:left;}
      /* Outer offsets include padding so the visible card still sits 20px from the corner;
         when many reminders are kept the stack scrolls instead of dropping any card. */
      .dtn-stack{position:absolute;right:10px;bottom:4px;display:flex;flex-direction:column;align-items:flex-end;gap:12px;
        max-width:calc(100vw - 20px);max-height:calc(100vh - 24px);overflow-y:auto;overflow-x:hidden;box-sizing:border-box;
        padding:10px 10px 16px 16px;pointer-events:none;scrollbar-width:thin;}
      .dtn-stack-active{pointer-events:auto;}
      .dtn-card{position:relative;flex:0 0 auto;pointer-events:auto;box-sizing:border-box;overflow:hidden;cursor:pointer;width:360px;height:208px;max-width:100%;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary,#1f2328);-webkit-user-select:none;user-select:none;}

      /* ---- completed: soft green floating toast, 18px radius, persists until dismissed ---- */
      .dtn-card-done{padding:14px 16px 16px;border-radius:18px;
        background-color:var(--dsw-alias-bg-layer-1,#ffffff);
        background-image:linear-gradient(135deg,rgba(16,185,129,.15),rgba(16,185,129,0) 48%);
        border:1px solid rgba(16,185,129,.30);
        box-shadow:0 18px 38px -16px rgba(6,95,70,.38),0 6px 16px rgba(0,0,0,.10);
        animation:dtnInDone .34s cubic-bezier(.2,.85,.25,1) backwards;
        transition:transform .18s ease,box-shadow .18s ease;}
      .dtn-card-done:hover{transform:translateY(-2px);box-shadow:0 22px 42px -16px rgba(6,95,70,.45),0 8px 20px rgba(0,0,0,.13);}

      /* ---- confirmation: amber action card, 14px radius, top bar, persistent ---- */
      .dtn-card-confirm{padding:14px 16px 16px;border-radius:14px;
        background-color:var(--dsw-alias-bg-layer-1,#ffffff);
        background-image:linear-gradient(180deg,rgba(245,158,11,.22),rgba(245,158,11,.06) 48%,rgba(245,158,11,0) 72%);
        border:1px solid rgba(245,158,11,.55);border-top:3px solid #f59e0b;
        box-shadow:0 20px 44px -14px rgba(180,83,9,.48),0 8px 22px rgba(0,0,0,.15);
        animation:dtnInConfirm .30s cubic-bezier(.2,1.15,.3,1) backwards;}

      /* ---- error: red alert banner, 8px radius, thick left bar, striped corner, persists until dismissed ---- */
      .dtn-card-error{padding:14px 16px 16px;border-radius:8px;
        background-color:var(--dsw-alias-bg-layer-1,#ffffff);
        background-image:linear-gradient(100deg,rgba(220,38,38,.14),rgba(220,38,38,.03) 55%,rgba(220,38,38,0) 80%);
        border:1px solid rgba(220,38,38,.36);border-left:4px solid #dc2626;
        box-shadow:0 14px 30px -14px rgba(127,29,29,.48),0 5px 14px rgba(0,0,0,.12);
        animation:dtnInError .52s cubic-bezier(.36,.07,.19,.97) backwards;}
      .dtn-card-error::before{content:'';position:absolute;top:0;right:0;width:64px;height:8px;pointer-events:none;
        background:repeating-linear-gradient(135deg,rgba(220,38,38,.70) 0 3px,rgba(220,38,38,0) 3px 8px);}

      /* ---- app identity strip: the DSH whale mark + product name ---- */
      .dtn-brand{display:flex;align-items:center;gap:6px;margin:0 0 9px;min-width:0;font-size:11px;line-height:16px;font-weight:650;letter-spacing:.01em;color:var(--dsw-alias-label-secondary,#57606a);}
      .dtn-brand-mark{flex:0 0 auto;width:17px;height:15px;background-color:var(--dsw-alias-brand-primary,#4d6bfe);-webkit-mask:${BRAND_MASK} center/contain no-repeat;mask:${BRAND_MASK} center/contain no-repeat;}
      .dtn-brand-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}

      .dtn-head{display:flex;align-items:flex-start;gap:12px;position:relative;z-index:1;}
      .dtn-badge{flex:0 0 auto;width:40px;height:40px;display:flex;align-items:center;justify-content:center;position:relative;box-sizing:border-box;}
      .dtn-card-done .dtn-badge{border-radius:50%;background:linear-gradient(145deg,#34d399,#059669);color:#fff;
        box-shadow:0 8px 16px -6px rgba(5,150,105,.62),inset 0 1px 0 rgba(255,255,255,.35);}
      .dtn-card-confirm .dtn-badge{border-radius:12px;background:linear-gradient(145deg,#fde68a,#f59e0b);color:#3b2400;
        box-shadow:0 8px 16px -6px rgba(217,119,6,.62),inset 0 1px 0 rgba(255,255,255,.45);}
      .dtn-card-confirm .dtn-badge::after{content:'';position:absolute;inset:-5px;border-radius:17px;border:2px solid rgba(245,158,11,.55);
        animation:dtnPulse 1.8s ease-out infinite;pointer-events:none;}
      .dtn-card-error .dtn-badge{border-radius:10px;background:rgba(220,38,38,.12);color:var(--dsw-alias-state-error-primary,#dc2626);
        border:1px solid rgba(220,38,38,.35);}

      .dtn-copy{flex:1 1 auto;min-width:0;}
      .dtn-eyebrow{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:650;letter-spacing:.06em;line-height:16px;
        padding:1px 7px 1px 6px;border-radius:6px;margin-bottom:5px;}
      .dtn-eyebrow-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:0 0 auto;}
      .dtn-card-done .dtn-eyebrow{background:rgba(16,185,129,.15);color:var(--dsw-alias-state-success-primary,#047857);}
      .dtn-card-confirm .dtn-eyebrow{background:linear-gradient(180deg,#fbbf24,#f59e0b);color:#3b2400;border-radius:999px;padding:1px 9px 1px 8px;}
      .dtn-card-error .dtn-eyebrow{background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;border-radius:4px;letter-spacing:.08em;padding:1px 6px;}

      .dtn-heading{font-size:15px;font-weight:650;line-height:1.35;color:var(--dsw-alias-label-primary,#1f2328);word-break:break-word;}
      .dtn-card-confirm .dtn-heading{font-size:16px;}
      .dtn-detail{font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,#57606a);margin-top:2px;overflow-wrap:anywhere;
        display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
      .dtn-session{font-size:11.5px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#818898);margin-top:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}

      .dtn-close{flex:0 0 auto;width:22px;height:22px;display:flex;align-items:center;justify-content:center;border:0;padding:0;margin:-2px -4px 0 0;
        border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary,#8b939c);cursor:pointer;transition:background .15s,color .15s;}
      .dtn-close:hover{background:rgba(127,127,127,.16);color:var(--dsw-alias-label-primary,#1f2328);}

      .dtn-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;position:relative;z-index:1;}
      .dtn-read{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:0 0 auto;cursor:pointer;white-space:nowrap;font:inherit;font-size:12.5px;line-height:18px;font-weight:550;padding:5px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.32));background:transparent;color:var(--dsw-alias-label-secondary,#57606a);transition:background .15s,color .15s,border-color .15s;}
      .dtn-read:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#1f2328);}
      .dtn-action{display:inline-flex;align-items:center;gap:6px;border:0;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;
        transition:transform .15s ease,filter .15s ease,background .15s ease;}
      .dtn-arrow{display:inline-block;transition:transform .15s ease;}
      .dtn-action:hover .dtn-arrow{transform:translateX(3px);}
      .dtn-card-done .dtn-action{padding:5px 12px;border-radius:999px;background:rgba(16,185,129,.15);color:var(--dsw-alias-state-success-primary,#047857);border:1px solid rgba(16,185,129,.28);}
      .dtn-card-done .dtn-action:hover{background:rgba(16,185,129,.24);}
      .dtn-card-confirm .dtn-foot{justify-content:space-between;}
      .dtn-card-confirm .dtn-read{padding:9px 14px;border-radius:10px;font-size:13px;line-height:18px;}
      .dtn-card-confirm .dtn-action{flex:1 1 auto;min-width:0;justify-content:center;padding:9px 12px;border-radius:10px;
        background:linear-gradient(180deg,#fbbf24,#f59e0b);color:#3b2400;font-size:13.5px;
        box-shadow:0 6px 14px -4px rgba(217,119,6,.58),inset 0 1px 0 rgba(255,255,255,.45);}
      .dtn-card-confirm .dtn-action:hover{filter:brightness(1.05);}
      .dtn-card-confirm .dtn-action:active{transform:scale(.99);}
      .dtn-card-error .dtn-action{padding:5px 11px;border-radius:6px;background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;
        box-shadow:0 4px 10px -4px rgba(220,38,38,.55);}
      .dtn-card-error .dtn-action:hover{filter:brightness(1.08);}

      @keyframes dtnInDone{from{opacity:0;transform:translateY(14px) scale(.98);}to{opacity:1;transform:translateY(0) scale(1);}}
      @keyframes dtnInConfirm{from{opacity:0;transform:translateY(10px) scale(.9);}to{opacity:1;transform:translateY(0) scale(1);}}
      @keyframes dtnInError{0%{opacity:0;transform:translateX(0);}25%{opacity:1;transform:translateX(-6px);}50%{transform:translateX(5px);}68%{transform:translateX(-3px);}84%{transform:translateX(2px);}100%{opacity:1;transform:translateX(0);}}
      @keyframes dtnPulse{0%{transform:scale(.94);opacity:.75;}70%{transform:scale(1.16);opacity:0;}100%{transform:scale(1.16);opacity:0;}}

      @media (prefers-reduced-motion: reduce){
        .dtn-card{animation:none !important;}
        .dtn-card-confirm .dtn-badge::after{animation:none !important;opacity:.4;}
        .dtn-action,.dtn-arrow,.dtn-read{transition:none;}
      }
    `

    const SETTINGS_CSS = `
      .dtn-set{padding:16px 0;display:flex;flex-direction:column;gap:10px;}
      .dtn-set-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;}
      .dtn-set-title{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary,#1f2328);}
      .dtn-set-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#57606a);margin-top:2px;max-width:60ch;}
      .dtn-set-body{display:flex;flex-direction:column;gap:8px;}
      .dtn-set-row{display:flex;align-items:center;justify-content:space-between;gap:12px;}
      .dtn-set-row-label{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#1f2328);}
      .dtn-set-hint{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#818898);}
      .dtn-set-warn{font-size:11.5px;line-height:17px;color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary,#b45309));}
      .dtn-set-preview{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:2px;}
      .dtn-chip{appearance:none;-webkit-appearance:none;border-radius:999px;padding:4px 12px;font:inherit;font-size:12px;line-height:18px;font-weight:550;
        cursor:pointer;border:1px solid transparent;transition:filter .15s,transform .15s;}
      .dtn-chip:hover{filter:brightness(1.05);transform:translateY(-1px);}
      .dtn-chip:active{transform:none;}
      .dtn-chip-done{background:rgba(16,185,129,.15);color:var(--dsw-alias-state-success-primary,#047857);border-color:rgba(16,185,129,.3);}
      .dtn-chip-confirm{background:linear-gradient(180deg,#fbbf24,#f59e0b);color:#3b2400;}
      .dtn-chip-error{background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;border-radius:6px;}
      .dtn-set-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
      .dtn-set-btn{appearance:none;-webkit-appearance:none;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.35));background:transparent;
        color:var(--dsw-alias-label-primary,#1f2328);border-radius:8px;padding:4px 10px;font:inherit;font-size:12px;line-height:18px;cursor:pointer;}
      .dtn-set-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));}
      .dtn-switch{position:relative;flex:0 0 auto;width:36px;height:20px;border-radius:999px;border:0;padding:0;cursor:pointer;
        background:var(--dsw-alias-border-l4,rgba(127,127,127,.4));transition:background .18s ease;}
      .dtn-switch-on{background:var(--dsw-alias-brand-primary,#4d6bfe);}
      .dtn-switch-thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;
        box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .18s cubic-bezier(.2,.85,.25,1);}
      .dtn-switch-on .dtn-switch-thumb{transform:translateX(16px);}
      @media (prefers-reduced-motion: reduce){.dtn-switch,.dtn-switch-thumb,.dtn-chip{transition:none;}}
    `

    // ------------------------------------------------------------- components

    function ReminderIcon(props) {
      const base = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' }
      if (props.type === 'done') {
        return h('svg', base,
          h('path', { d: 'M5 12.5l4.3 4.3L19 7', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' })
        )
      }
      if (props.type === 'confirm') {
        return h('svg', base,
          h('path', { d: 'M9.1 8.9a3 3 0 1 1 4.4 2.7c-.9.5-1.5 1-1.5 2', stroke: 'currentColor', strokeWidth: 2.3, strokeLinecap: 'round' }),
          h('circle', { cx: 12, cy: 17.2, r: 1.45, fill: 'currentColor' })
        )
      }
      return h('svg', base,
        h('path', { d: 'M12 4.4 21 19.4H3L12 4.4Z', stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round' }),
        h('path', { d: 'M12 9.8v4.6', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round' }),
        h('circle', { cx: 12, cy: 16.75, r: 1.1, fill: 'currentColor' })
      )
    }

    function ReminderCard(props) {
      const t = props.t
      return h('div', {
        className: 'dtn-card dtn-card-' + t.type,
        role: t.type === 'done' ? 'status' : 'alert',
        'aria-live': t.type === 'done' ? 'polite' : 'assertive',
        onClick: function () { primaryAction(t) },
      },
        h('div', { className: 'dtn-brand' },
          h('span', { className: 'dtn-brand-mark', 'aria-hidden': 'true' }),
          h('span', { className: 'dtn-brand-name' }, TX.brand)
        ),
        h('div', { className: 'dtn-head' },
          h('div', { className: 'dtn-badge' }, h(ReminderIcon, { type: t.type })),
          h('div', { className: 'dtn-copy' },
            h('div', { className: 'dtn-eyebrow' },
              h('span', { className: 'dtn-eyebrow-dot', 'aria-hidden': 'true' }),
              t.eyebrow || ''
            ),
            h('div', { className: 'dtn-heading' }, t.heading || ''),
            t.detail ? h('div', { className: 'dtn-detail' }, t.detail) : null,
            t.title ? h('div', { className: 'dtn-session', title: t.title }, (t.demo ? TX.previewBadge + ' · ' : '') + t.title) : null
          ),
          h('button', {
            type: 'button',
            className: 'dtn-close',
            'aria-label': TX.close,
            title: TX.close,
            onClick: function (e) { e.stopPropagation(); removeToast(t.id) },
          },
            h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
              h('path', { d: 'M2.5 2.5l7 7M9.5 2.5l-7 7', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' })
            )
          )
        ),
        h('div', { className: 'dtn-foot' },
          h('button', {
            type: 'button',
            className: 'dtn-read',
            title: TX.readTitle,
            'aria-label': TX.readTitle,
            onClick: function (e) { e.stopPropagation(); removeToast(t.id) },
          }, TX.read),
          t.actionLabel ? h('button', {
            type: 'button',
            className: 'dtn-action',
            onClick: function (e) { e.stopPropagation(); primaryAction(t) },
          }, t.actionLabel, h('span', { className: 'dtn-arrow', 'aria-hidden': 'true' }, '→')) : null
        )
      )
    }

    function Overlay() {
      const s = useStore()
      return h('div', { className: 'dtn-layer' },
        h('style', null, OVERLAY_CSS),
        h('div', {
          className: 'dtn-stack' + (s.toasts.length ? ' dtn-stack-active' : ''),
          role: 'region',
          'aria-label': TX.app,
        },
          s.toasts.map(function (t) { return h(ReminderCard, { key: t.id, t: t }) })
        )
      )
    }

    function Switch(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label,
        title: props.label,
        className: 'dtn-switch' + (props.checked ? ' dtn-switch-on' : ''),
        onClick: function () { props.onChange(!props.checked) },
      }, h('span', { className: 'dtn-switch-thumb' }))
    }

    function SettingsRow() {
      const s = useStore()
      const p = s.prefs
      const chips = [
        { type: 'done', label: TX.settings.previewDone },
        { type: 'confirm', label: TX.settings.previewConfirm },
        { type: 'error', label: TX.settings.previewError },
      ]
      return h('div', { className: 'dtn-set' },
        h('style', null, SETTINGS_CSS),
        h('div', { className: 'dtn-set-head' },
          h('div', null,
            h('div', { className: 'dtn-set-title' }, TX.settings.title),
            h('div', { className: 'dtn-set-desc' }, TX.settings.desc)
          ),
          h(Switch, { checked: p.enabled, onChange: function (v) { setPref('enabled', v) }, label: TX.settings.title })
        ),
        p.enabled ? h('div', { className: 'dtn-set-body' },
          h('div', { className: 'dtn-set-row' },
            h('div', null,
              h('div', { className: 'dtn-set-row-label' }, TX.settings.system),
              h('div', { className: 'dtn-set-hint' }, s.perm === 'unavailable' ? TX.settings.unavailable : TX.settings.systemHint)
            ),
            h(Switch, {
              checked: p.system,
              onChange: function (v) {
                if (v && currentPermission() === 'default') askPermission()
                setPref('system', v)
              },
              label: TX.settings.system,
            })
          ),
          p.system && s.perm === 'default' ? h('div', { className: 'dtn-set-actions' },
            h('button', { type: 'button', className: 'dtn-set-btn', onClick: askPermission }, TX.settings.allow)
          ) : null,
          p.system && s.perm === 'denied' ? h('div', { className: 'dtn-set-warn' }, TX.settings.denied) : null,
          h('div', { className: 'dtn-set-row' },
            h('div', null,
              h('div', { className: 'dtn-set-row-label' }, TX.settings.sound),
              h('div', { className: 'dtn-set-hint' }, TX.settings.soundHint)
            ),
            h(Switch, {
              checked: p.sound,
              onChange: function (v) { setPref('sound', v); if (v) playSound('done') },
              label: TX.settings.sound,
            })
          ),
          h('div', { className: 'dtn-set-preview' },
            h('span', { className: 'dtn-set-hint' }, TX.settings.preview),
            chips.map(function (c) {
              return h('button', {
                key: c.type,
                type: 'button',
                className: 'dtn-chip dtn-chip-' + c.type,
                onClick: function () { preview(c.type) },
              }, c.label)
            })
          ),
          h('div', { className: 'dtn-set-hint' }, TX.settings.previewHint)
        ) : null
      )
    }

    // ----------------------------------------------------------------- engine

    const TEAM_STATE_ENDPOINT = '/plugins/dsh-agent-teams/state'

    // Reads the installed AgentTeams plugin's own state view for one captain
    // session. Any failure resolves to null, which keeps the normal reminder
    // behaviour instead of suppressing notifications silently.
    function fetchAgentTeams(sessionId) {
      return new Promise(function (resolve) {
        let fetchFn = null
        try { fetchFn = typeof fetch === 'function' ? fetch : null } catch (e) {}
        if (!fetchFn) { resolve(null); return }
        let settled = false
        let ctrl = null
        let timer = 0
        function finish(value) {
          if (settled) return
          settled = true
          if (timer) { try { clearTimeout(timer) } catch (e) {} }
          resolve(value)
        }
        try {
          if (typeof AbortController === 'function') ctrl = new AbortController()
          timer = setTimeout(function () {
            try { if (ctrl) ctrl.abort() } catch (e) {}
            finish(null)
          }, 2500)
        } catch (e) {}
        let request
        try {
          request = fetchFn(TEAM_STATE_ENDPOINT + '?session=' + encodeURIComponent(sessionId) + '&summary=1', {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
            signal: ctrl ? ctrl.signal : undefined,
          })
        } catch (e) { finish(null); return }
        if (!request || typeof request.then !== 'function') { finish(null); return }
        request.then(function (res) {
          if (!res || res.ok !== true) throw new Error('agent teams state unavailable')
          return res.json()
        }).then(function (body) {
          finish(body && Array.isArray(body.teams) ? body.teams : null)
        }).catch(function () { finish(null) })
      })
    }

    function hasActiveTeamWork(team) {
      const members = Array.isArray(team.members) ? team.members : []
      for (const m of members) {
        if (m && (m.activity === 'working' || m.status === 'working')) return true
      }
      const tasks = Array.isArray(team.tasks) ? team.tasks : []
      for (const t of tasks) {
        if (t && (t.status === 'pending' || t.status === 'claimed' || t.status === 'in_progress')) return true
      }
      return false
    }

    // Mirrors @nanmicoder/dsh-agent-teams' isTeamRunning semantics and adds the
    // staged-plan cases: awaiting_review needs the user, everything else in a
    // live team is internal progress and must not raise completion/error popups.
    function classifyAgentTeams(teams) {
      if (!Array.isArray(teams)) return { mode: 'none', team: null }
      for (const team of teams) {
        if (!team || typeof team !== 'object' || team.archived === true) continue
        const ctl = team.runtimeControl && team.runtimeControl.status
        if (team.halted === true || ctl === 'paused' || ctl === 'pausing' || ctl === 'resuming') {
          return { mode: 'suppress', team: team }
        }
        const phase = team.phase || 'running'
        if (phase === 'staged') {
          const reviewState = team.planReviewState || 'awaiting_review'
          if (reviewState === 'awaiting_review') return { mode: 'confirm', team: team }
          return { mode: 'suppress', team: team }
        }
        if (hasActiveTeamWork(team)) return { mode: 'suppress', team: team }
      }
      return { mode: 'none', team: null }
    }

    function startEngine(ctx) {
      boundSessions = ctx.sessions
      boundOpen = function (id) { ctx.uiWorkspace.openSession(id) }
      const status = ctx.uiSession.sessionStatus
      // prev: id -> { running, turn } (turn = last handled completedTurn)
      const prev = new Map()
      const lastPending = new Map()
      // A turn that finished while a confirmation was still on screen waits here.
      const deferred = new Map()
      let initialized = false
      let stopped = false
      // After a page load/reconnect, DSH can deliver old sessions' status one
      // by one. A session whose first observed state is already "finished and
      // unread" is history from before this engine started, not a new run;
      // adopt such entries silently for a short baseline window so refreshing
      // the window never replays old completion popups.
      const STARTUP_BASELINE_MS = 6000
      let baselineUntil = Date.now() + STARTUP_BASELINE_MS
      const gateSeq = new Map()
      const teamConfirmSeen = new Map()
      const teamWatchTimers = new Map()
      // P2-3: token per session bumped whenever a card is replaced/removed or a
      // watcher is stopped, so a stale in-flight recheck cannot clear a newer
      // card; plus consecutive failed rechecks per session (bounded re-arm).
      const teamWatchAttempt = new Map()
      const teamWatchFails = new Map()
      let gateEpoch = 0

      function cancelGate(id) {
        gateSeq.set(id, (gateSeq.get(id) || 0) + 1)
      }

      // P1-1 helper: is a confirmation card for this session already on screen?
      // When the card carries a request key, only that same key counts as a
      // duplicate; a card from an older interaction does not suppress a new one.
      function hasConfirmCard(id, requestKey) {
        for (const t of toasts) {
          if (t.demo || t.type !== 'confirm' || (t.source || null) !== null || t.sessionId !== id) continue
          if (requestKey != null && t.requestKey != null) {
            if (String(t.requestKey) !== String(requestKey)) continue
          }
          return true
        }
        return false
      }

      function clearTeamConfirm(id) {
        teamConfirmSeen.delete(id)
        // P2-3: invalidate any in-flight recheck armed for the removed card.
        teamWatchAttempt.set(id, (teamWatchAttempt.get(id) || 0) + 1)
        teamWatchFails.delete(id)
        clearConfirm(id, 'team')
      }

      function stopTeamWatch(id) {
        const timer = teamWatchTimers.get(id)
        if (timer === undefined) return
        teamWatchTimers.delete(id)
        teamWatchAttempt.set(id, (teamWatchAttempt.get(id) || 0) + 1)
        teamWatchFails.delete(id)
        try { clearTimeout(timer) } catch (e) {}
      }

      // A team-plan reminder is sticky like every other reminder. Re-check its
      // state occasionally so a plan that has already been approved, revised or
      // discarded does not leave a stale "waiting for you" card behind.
      // P2-3: a failed or timed-out recheck re-arms (bounded) instead of dying
      // forever, and a response armed for an older card never clears a newer one.
      function watchTeamConfirm(id) {
        if (stopped || teamWatchTimers.has(id)) return
        const attempt = (teamWatchAttempt.get(id) || 0) + 1
        teamWatchAttempt.set(id, attempt)
        let timer = 0
        timer = setTimeout(function () {
          teamWatchTimers.delete(id)
          if (stopped) return
          const stillShown = function () {
            return toasts.some(function (t) {
              return t.type === 'confirm' && (t.source || null) === 'team' && t.sessionId === id
            })
          }
          if (!stillShown()) return
          fetchAgentTeams(id).then(function (teams) {
            if (stopped || !stillShown()) return
            if (teamWatchAttempt.get(id) !== attempt) return
            if (teams === null) {
              // Unavailable/timeout: keep re-checking for a few rounds, then
              // give up quietly (the card stays; the user can still act).
              const fails = (teamWatchFails.get(id) || 0) + 1
              if (fails <= 3) { teamWatchFails.set(id, fails); watchTeamConfirm(id) }
              else { teamWatchFails.delete(id) }
              return
            }
            teamWatchFails.delete(id)
            const cls = classifyAgentTeams(teams)
            if (cls.mode === 'confirm') { watchTeamConfirm(id); return }
            teamConfirmSeen.delete(id)
            clearConfirm(id, 'team')
          })
        }, 3000)
        if (timer && typeof timer.unref === 'function') timer.unref()
        teamWatchTimers.set(id, timer)
      }

      // A turn ended while an AgentTeams team is still active, paused, or
      // staged for revision. Only a staged plan awaiting the user's review gets
      // a popup; once the team is finished, the normal done/error reminder runs.
      function deliverCompletion(sessionId, row, failed, turn) {
        if (stopped || !prefs.enabled) return
        if (typeof fetch !== 'function') { announceCompletion(sessionId, row, failed, turn); return }
        const seq = (gateSeq.get(sessionId) || 0) + 1
        gateSeq.set(sessionId, seq)
        const epoch = gateEpoch
        fetchAgentTeams(sessionId).then(function (teams) {
          if (stopped || !prefs.enabled) return
          if (epoch !== gateEpoch || (gateSeq.get(sessionId) || 0) !== seq) return
          let current = null
          try { current = status.getSnapshot().get(sessionId) } catch (e) {}
          if (current && (current.running === true || current.pendingInteraction)) return
          const list = listSnapshot()
          if (!list || !Array.isArray(list.ids) || list.ids.indexOf(sessionId) === -1) return
          const freshRow = (list.byId && list.byId[sessionId]) || row
          if (freshRow && freshRow.origin === 'subagent') return
          if (teams === null) { announceCompletion(sessionId, freshRow, failed, turn); return }
          const cls = classifyAgentTeams(teams)
          if (cls.mode === 'confirm') {
            const key = String(cls.team.teamId || cls.team.name || '') + '|' + String(cls.team.planReviewState || 'awaiting_review')
            if (teamConfirmSeen.get(sessionId) !== key) {
              teamConfirmSeen.set(sessionId, key)
              announceTeamPlan(sessionId, freshRow, cls.team)
              watchTeamConfirm(sessionId)
            }
            return
          }
          if (cls.mode === 'suppress') return
          announceCompletion(sessionId, freshRow, failed, turn)
        })
      }

      // P1-1 companion: one-shot team-state probe for the startup/reconnect
      // baseline. A plan staged while DSH was away never crosses a turn
      // boundary, so without this probe its confirmation card would never
      // appear. Guarded by the gate epoch so a quick disconnect invalidates
      // the response.
      function probeTeamPlanAtBaseline(id, probeEpoch) {
        if (stopped || typeof fetch !== 'function') return
        fetchAgentTeams(id).then(function (teams) {
          if (stopped || gateEpoch !== probeEpoch) return
          if (teams === null) return
          let current = null
          try { current = status.getSnapshot().get(id) } catch (e) {}
          if (current && (current.running === true || current.pendingInteraction)) return
          const row = (listSnapshot().byId || {})[id] || null
          if (row && row.origin === 'subagent') return
          const cls = classifyAgentTeams(teams)
          if (cls.mode !== 'confirm') return
          const key = String(cls.team.teamId || cls.team.name || '') + '|' + String(cls.team.planReviewState || 'awaiting_review')
          if (teamConfirmSeen.get(id) === key) return
          teamConfirmSeen.set(id, key)
          announceTeamPlan(id, row, cls.team)
          watchTeamConfirm(id)
        })
      }

      function listSnapshot() {
        try { return ctx.sessions.list.getSnapshot() } catch (e) { return { phase: 'loading', ids: [], byId: {} } }
      }

      // DSH's own reading records (Host-confirmed completedTurn + failed). They
      // stay accurate for the Session the user is currently looking at, where
      // the public completionUnread/completionFailed flags are intentionally
      // false. The field is marked @internal by DSH, so every access is guarded
      // and the legacy unread flags remain as a fallback.
      function readingSnapshot() {
        try {
          const model = status.reading
          if (!model || !model.state || typeof model.state.getSnapshot !== 'function') return null
          const snap = model.state.getSnapshot()
          if (!snap || !snap.items) return null
          return snap
        } catch (e) { return null }
      }

      function turnOf(item) {
        return item && typeof item.completedTurn === 'number' ? item.completedTurn : 0
      }

      function applyState() {
        if (stopped) return
        let map
        try { map = status.getSnapshot() } catch (e) { return }
        let ready = true
        try {
          if (status.readingReady && typeof status.readingReady.getSnapshot === 'function') {
            ready = status.readingReady.getSnapshot() !== false
          }
        } catch (e) {}
        const reading = readingSnapshot()
        const items = reading ? reading.items : {}
        const readingLive = !!(reading && reading.ready !== false)
        if (reading && reading.ready === false) ready = false
        let list = listSnapshot()
        if (!list || !list.byId) list = { phase: 'loading', ids: [], byId: {} }
        const listed = function (id) { return Array.isArray(list.ids) && list.ids.indexOf(id) !== -1 }
        const hasItem = function (id) { return Object.prototype.hasOwnProperty.call(items, id) }

        if (!ready) {
          // Host read baseline is not available yet (startup or reconnect): the next
          // ready snapshot is seeded silently instead of replaying old completions.
          initialized = false
          baselineUntil = Date.now() + STARTUP_BASELINE_MS
          deferred.clear()
          gateEpoch++
          gateSeq.clear()
          return
        }

        if (!initialized) {
          gateEpoch++
          gateSeq.clear()
          for (const id of Array.from(teamWatchTimers.keys())) stopTeamWatch(id)
          for (const id of Array.from(teamConfirmSeen.keys())) clearConfirm(id, 'team')
          teamConfirmSeen.clear()
          const present = new Set()
          for (const entry of map) {
            const id = entry[0]
            const st = entry[1] || {}
            present.add(id)
            prev.set(id, { running: st.running === true, turn: turnOf(items[id]) })
            const pending = st.pendingInteraction
            lastPending.set(id, pending ? pending.key : null)
            if (!pending) {
              clearConfirm(id)
            } else if (!hasConfirmCard(id, pending.key)) {
              // P1-1: an interaction still waiting at startup/reconnect is not
              // history — announce it once. Skipped when a card carrying the
              // same request key is already on screen (same-renderer reload).
              announceConfirm(id, list.byId[id] || null, pending)
            }
          }
          for (const id of Object.keys(items)) {
            if (present.has(id)) continue
            prev.set(id, { running: false, turn: turnOf(items[id]) })
            present.add(id)
          }
          for (const entry of Array.from(lastPending.entries())) {
            if (entry[1] && !present.has(entry[0])) {
              lastPending.set(entry[0], null)
              clearConfirm(entry[0])
            }
          }
          for (const id of Array.from(prev.keys())) {
            if (!present.has(id)) prev.delete(id)
          }
          deferred.clear()
          initialized = true
          baselineUntil = Date.now() + STARTUP_BASELINE_MS
          // P1-1 companion: probe staged team plans once at the baseline. The
          // plan may be visible before any status entry arrives (restart /
          // other window), so walk the visible session list.
          const probeEpoch = gateEpoch
          for (const id of Array.from(list.ids)) {
            const row = list.byId[id] || null
            if (!row || row.origin === 'subagent') continue
            const st = map.get(id) || {}
            if (st.running === true || st.pendingInteraction) continue
            probeTeamPlanAtBaseline(id, probeEpoch)
          }
          return
        }

        const ids = new Set()
        for (const id of map.keys()) ids.add(id)
        for (const id of Object.keys(items)) ids.add(id)

        for (const id of ids) {
          const st = map.get(id) || {}
          if (!listed(id)) continue
          const row = list.byId[id] || null
          // Subagent catalog rows are internal work of a main conversation; that
          // conversation reports the overall completion/confirmation instead.
          if (row && row.origin === 'subagent') continue
          if (!hasItem(id) && !map.has(id)) continue
          const pending = st.pendingInteraction
          const key = pending ? pending.key : null
          const prevEnt = prev.get(id)
          const oldKey = lastPending.get(id)
          const isNew = prevEnt === undefined
          const wasRunning = !!prevEnt && prevEnt.running === true
          const nowRunning = st.running === true
          const item = hasItem(id) ? items[id] : undefined
          const turn = turnOf(item)
          const lastTurn = prevEnt ? prevEnt.turn : 0
          const inStartupBaseline = Date.now() < baselineUntil
          // A Host-confirmed newly completed turn. This works whether the
          // conversation is on screen, in another DSH view, or in another app.
          const turned = readingLive && item !== undefined && prevEnt !== undefined && turn > lastTurn && !(inStartupBaseline && !wasRunning && !deferred.has(id))

          if (nowRunning) {
            cancelGate(id)
            if (teamConfirmSeen.has(id)) clearTeamConfirm(id)
          }

          if (key && key !== oldKey) {
            lastPending.set(id, key)
            cancelGate(id)
            if (teamConfirmSeen.has(id)) clearTeamConfirm(id)
            announceConfirm(id, row, pending)
          } else if (!key && oldKey) {
            lastPending.set(id, null)
            clearConfirm(id)
          }

          if (turned) {
            // `failed` is the Host's own verdict for this exact turn (turn/end
            // reason.kind === 'error'), independent of whether it is unread.
            const failed = item.failed === true || (item.failed === undefined && st.completionFailed === true)
            deferred.set(id, { turn: turn, failed: failed, needTurn: false })
          } else if (readingLive) {
            if (isNew && !pending && !nowRunning && st.completionUnread && !inStartupBaseline) {
              // A brand-new, very short run finished before its first snapshot
              // was observed; only trust DSH's unread flag for this corner.
              deliverCompletion(id, row, st.completionFailed === true || (item !== undefined && item.failed === true), item !== undefined ? turnOf(item) : undefined)
            } else if (wasRunning && !nowRunning && !deferred.has(id)) {
              // Running stopped but the reading record has not advanced (yet).
              // Wait for the Host-confirmed frame so an error while focused is
              // still classified as an error rather than a success.
              deferred.set(id, { turn: lastTurn + 1, failed: st.completionFailed === true, needTurn: true })
            }
          } else {
            // Older/future DSH build without the reading model: keep the
            // public unread flags as a best-effort fallback.
            if (wasRunning && !nowRunning && !deferred.has(id)) {
              deferred.set(id, { turn: turn, failed: st.completionFailed === true, needTurn: false })
            } else if (isNew && !pending && !nowRunning && st.completionUnread && !inStartupBaseline) {
              deliverCompletion(id, row, st.completionFailed === true, undefined)
            }
          }

          if (deferred.has(id)) {
            const info = deferred.get(id)
            if (!listed(id) || (!hasItem(id) && !map.has(id))) {
              deferred.delete(id)
            } else if (!pending && !nowRunning && (!info.needTurn || (item !== undefined && turn >= info.turn))) {
              deferred.delete(id)
              deliverCompletion(id, row, info.failed, info.turn)
            }
          }

          prev.set(id, { running: nowRunning, turn: item !== undefined ? Math.max(turn, lastTurn) : lastTurn })
        }

        for (const entry of Array.from(lastPending.entries())) {
          const id = entry[0]
          const key = entry[1]
          if (key && !listed(id)) {
            lastPending.set(id, null)
            clearConfirm(id)
          }
        }
        for (const id of Array.from(teamConfirmSeen.keys())) {
          if (!listed(id)) clearTeamConfirm(id)
        }
        for (const id of Array.from(deferred.keys())) {
          if (!listed(id) || (!map.has(id) && !hasItem(id))) deferred.delete(id)
        }
        for (const id of Array.from(prev.keys())) {
          if (!map.has(id) && !listed(id) && !hasItem(id)) prev.delete(id)
        }
      }

      const unsubs = []
      try { unsubs.push(status.subscribe(applyState)) } catch (e) { console.warn('[dsh-task-notify] status subscribe failed', e) }
      try {
        if (status.readingReady && typeof status.readingReady.subscribe === 'function') {
          unsubs.push(status.readingReady.subscribe(applyState))
        }
      } catch (e) { console.warn('[dsh-task-notify] readingReady subscribe failed', e) }
      try {
        if (status.reading && status.reading.state && typeof status.reading.state.subscribe === 'function') {
          unsubs.push(status.reading.state.subscribe(applyState))
        }
      } catch (e) { console.warn('[dsh-task-notify] reading state subscribe failed', e) }
      try {
        if (ctx.sessions.list && typeof ctx.sessions.list.subscribe === 'function') {
          unsubs.push(ctx.sessions.list.subscribe(applyState))
        }
      } catch (e) {}

      perm = currentPermission()
      applyState()
      publish()

      return function dispose() {
        stopped = true
        gateEpoch++
        gateSeq.clear()
        for (const id of Array.from(teamWatchTimers.keys())) stopTeamWatch(id)
        for (const u of unsubs) { try { if (typeof u === 'function') u() } catch (e) {} }
        for (const t of toasts) safeClose(t.notif)
        toasts = []
        publish()
      }
    }

    function apply(ctx) {
      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-task-notify.overlay',
          order: 150,
        }, Overlay)
      })
      ctx.slots.inject('settings.general.group.notifications.item', function () {
        return ctx.slots.register({
          name: 'settings.general.group.notifications.item',
          id: 'dsh-task-notify.settings',
          order: 10,
        }, SettingsRow)
      })
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () { return startEngine(ctx) }, 'dsh-task-notify: reminder engine')
      } else {
        startEngine(ctx)
      }
    }

    return {
      inject: ['slots', 'sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace'],
      apply: apply,
    }
  },
})
