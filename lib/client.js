/* dsh-notify-cards — browser half.
 *
 * A small reminder engine plus two UI surfaces:
 *   - shell.overlay: in-app reminder cards (done / confirmation / run error)
 *   - settings.general.group.notifications.item: preferences + live previews
 *
 * Plain JS on purpose (no build step): published through __ModuleLoader__.load.
 */
window.__ModuleLoader__.load({
  id: 'dsh-notify-cards',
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
      // v2 fold controls (Scheme A compact bar) + collapsed word per kind.
      fold: L('手动折叠（保持折叠，不再自动展开）', 'Collapse (stays collapsed until you expand it)'),
      foldShort: L('手动折叠', 'Collapse'),
      expand: L('展开完整卡片', 'Expand reminder'),
      collapsedAria: L('已折叠：%WORD%，%SESSION%。按 Enter 展开。', 'Collapsed: %WORD%, %SESSION%. Press Enter to expand.'),
      words: {
        done: L('运行结束', 'Run ended'),
        confirm: L('需要确认', 'Action needed'),
        error: L('运行异常', 'Run failed'),
      },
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
      // v2: generic copy for confirmations raised by third-party waiting
      // adapters. An adapter may supply its own title/detail in its signal.
      adapterConfirm: {
        eyebrow: L('需要你确认', 'ACTION REQUIRED'),
        heading: L('有插件请求等你确认', 'A plugin is waiting for your confirmation'),
        detail: L('已注册的插件状态显示有事项等待你处理，点击回到会话查看', 'A registered plugin reports an item waiting for you — open the conversation to review it'),
        osLabel: L('插件待确认', 'Plugin confirmation needed'),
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
        autoCollapse: L('60 秒后自动折叠提醒卡', 'Collapse reminder cards after 60 seconds'),
        autoCollapseHint: L(
          '提醒卡出现 60 秒后收成紧凑条，点一下可重新展开并重新计时；关闭此开关后已展开的卡保持展开，仍可随时手动折叠。',
          'After 60 seconds a reminder folds into a compact bar; click it to expand again and restart the timer. Turning this off keeps expanded cards open; you can still fold them manually.'
        ),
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

    const PREFS_KEY = 'dsh-notify-cards.prefs.v1'
    const LEGACY_PREFS_KEY = 'dsh-task-notify.prefs.v1'

    function loadPrefs() {
      try {
        const raw = localStorage.getItem(PREFS_KEY) || localStorage.getItem(LEGACY_PREFS_KEY)
        if (raw) {
          const p = JSON.parse(raw)
          return {
            enabled: p.enabled !== false,
            system: p.system !== false,
            sound: p.sound !== false,
            // v2: default ON; an older v0.1.x prefs blob without the field migrates to true.
            autoCollapse: p.autoCollapse !== false,
          }
        }
      } catch (e) {}
      return { enabled: true, system: true, sound: true, autoCollapse: true }
    }

    let prefs = loadPrefs()
    const prefListeners = new Set()

    function savePrefs() {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch (e) {}
    }

    function currentPermission() {
      try { return typeof Notification === 'undefined' ? 'unavailable' : Notification.permission } catch (e) { return 'unavailable' }
    }

    let toasts = []
    let nextId = 1
    let perm = currentPermission()
    function prefsSnapshot() {
      return { enabled: prefs.enabled, system: prefs.system, sound: prefs.sound, autoCollapse: prefs.autoCollapse }
    }
    let snap = { toasts: toasts.slice(), prefs: prefsSnapshot(), perm: perm }
    const listeners = new Set()

    function publish() {
      snap = { toasts: toasts.slice(), prefs: prefsSnapshot(), perm: perm }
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
      if (key !== 'enabled' && key !== 'system' && key !== 'sound' && key !== 'autoCollapse') return
      prefs[key] = !!value
      savePrefs()
      if (key === 'system' && value) perm = currentPermission()
      // v2 collapse preference: turning auto-fold OFF cancels every armed
      // countdown, leaves expanded cards expanded and restores cards that were
      // only auto-folded by the timer; a card the user folded by hand keeps
      // that choice. Turning it back ON arms a fresh 60s countdown for cards
      // that are still expanded. Manual folding stays available either way.
      if (key === 'autoCollapse') {
        for (const t of toasts) {
          if (!prefs.autoCollapse) {
            clearCollapseTimer(t.id)
            if (t.collapsed && !t.foldManual) t.collapsed = false
          } else if (!t.collapsed && !t.leaving) scheduleCollapse(t.id)
        }
      }
      publish()
      for (const l of Array.from(prefListeners)) {
        try { l(key, prefs[key]) } catch (e) {}
      }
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
      try { boundOpen(id) } catch (e) { console.warn('[dsh-notify-cards] openSession failed', e) }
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

    // ---- v2 local card lifecycle timers --------------------------------
    // Every timer is keyed by toast id and cleared whenever the card is
    // removed/replaced/disposed, so closed cards and disposed engines never
    // keep callbacks alive.
    const COLLAPSE_AFTER_MS = 60000
    const LEAVE_ANIM_MS = 190
    const collapseTimers = new Map()
    const removeTimers = new Map()
    // Engine hook invoked right before a pending card is auto-dismissed, so
    // the still-unanswered signal can be recorded as digested.
    let leaveHook = null

    function unrefTimer(timer) {
      try { if (timer && typeof timer.unref === 'function') timer.unref() } catch (e) {}
      return timer
    }

    function findToastById(id) {
      for (const t of toasts) if (t.id === id) return t
      return null
    }

    function clearCollapseTimer(id) {
      if (!collapseTimers.has(id)) return
      const timer = collapseTimers.get(id)
      collapseTimers.delete(id)
      try { clearTimeout(timer) } catch (e) {}
    }

    // Arm (or re-arm) the 60s auto-fold countdown for an expanded card.
    // While collapsed — manually or automatically — no timer is kept.
    function scheduleCollapse(id) {
      clearCollapseTimer(id)
      if (!prefs.autoCollapse) return
      const t = findToastById(id)
      if (!t || t.collapsed || t.leaving) return
      let timer
      try {
        timer = unrefTimer(setTimeout(function () {
          collapseTimers.delete(id)
          const cur = findToastById(id)
          if (!cur || cur.collapsed || cur.leaving || !prefs.autoCollapse) return
          // Manual folding is the user's decision and never auto-expands.
          cur.collapsed = true
          cur.foldManual = false
          publish()
        }, COLLAPSE_AFTER_MS))
      } catch (e) { return }
      collapseTimers.set(id, timer)
    }

    // Manual fold: stays collapsed until the user expands it again.
    function foldToast(id) {
      const t = findToastById(id)
      if (!t) return
      clearCollapseTimer(id)
      t.collapsed = true
      t.foldManual = true
      publish()
    }

    // Expanding restarts the 60s countdown from zero. Cards the user folded
    // by hand simply return to the expanded state.
    function expandToast(id) {
      const t = findToastById(id)
      if (!t) return
      t.collapsed = false
      t.foldManual = false
      clearCollapseTimer(id)
      scheduleCollapse(id)
      publish()
    }

    function prefersReducedMotion() {
      try {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      } catch (e) { return false }
    }

    function clearToastRemoval(id) {
      if (!removeTimers.has(id)) return
      const timer = removeTimers.get(id)
      removeTimers.delete(id)
      try { clearTimeout(timer) } catch (e) {}
    }

    function scheduleToastRemoval(id) {
      clearToastRemoval(id)
      let timer
      try {
        timer = unrefTimer(setTimeout(function () {
          removeTimers.delete(id)
          removeToast(id)
        }, LEAVE_ANIM_MS))
      } catch (e) { removeToast(id); return }
      removeTimers.set(id, timer)
    }

    function clearAllToastTimers() {
      for (const id of Array.from(collapseTimers.keys())) clearCollapseTimer(id)
      for (const id of Array.from(removeTimers.keys())) clearToastRemoval(id)
    }

    // "Back to DSH": fade out and dismiss every local reminder (real and
    // preview cards). Only event-driven "left and came back" calls this.
    // Pending confirmations are digested through leaveHook first, without
    // touching DSH session state, read marks or the pending interaction itself.
    // Returns the number of cards that were still on screen.
    function autoDismissAll() {
      const targets = toasts.filter(function (t) { return !t.leaving })
      if (!targets.length) return 0
      const reduce = prefersReducedMotion()
      const goneIds = []
      for (const t of targets) {
        if (leaveHook) { try { leaveHook(t) } catch (e) {} }
        clearCollapseTimer(t.id)
        safeClose(t.notif)
        t.notif = null
        if (reduce) {
          goneIds.push(t.id)
        } else {
          t.leaving = true
          scheduleToastRemoval(t.id)
        }
      }
      if (goneIds.length) {
        toasts = toasts.filter(function (t) { return goneIds.indexOf(t.id) === -1 })
      }
      publish()
      return targets.length
    }

    function removeToast(id) {
      clearCollapseTimer(id)
      clearToastRemoval(id)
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
        for (const d of dup) {
          clearCollapseTimer(d.id)
          clearToastRemoval(d.id)
          safeClose(d.notif)
        }
      }
      const toast = Object.assign({}, spec, {
        id: nextId++,
        // Every reminder waits for the user. It never auto-closes; after 60s
        // it only folds into the compact bar, ready to be expanded again.
        sticky: true,
        ttl: null,
        remainingMs: 0,
        createdAt: Date.now(),
        notif: null,
        collapsed: false,
        foldManual: false,
        leaving: false,
      })
      toasts.push(toast)
      scheduleCollapse(toast.id)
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

    // v2: adapter-driven confirmation. The built-in AgentTeams adapter feeds
    // its team-plan copy through the same WaitingSignal fields a third-party
    // descriptor can fill in; `cardSource` keeps the historical 'team' marker
    // (and card dedupe) for that adapter while custom adapters use their id.
    function announceAdapterConfirm(adapter, sessionId, row, signal) {
      if (!prefs.enabled) return
      const session = labelOf(row, sessionId)
      const detail = signal.detail || TX.adapterConfirm.detail
      const heading = signal.title || TX.adapterConfirm.heading
      const source = adapter.cardSource || adapter.id
      pushReminder('confirm', {
        sessionId: sessionId,
        source: source,
        title: session,
        eyebrow: signal.eyebrow || TX.adapterConfirm.eyebrow,
        heading: heading,
        detail: detail,
        actionLabel: TX.confirm.action,
        osTitle: '⏳ ' + (signal.osLabel || TX.adapterConfirm.osLabel) + ' · DeepSeek Harness',
        osBody: session + ' — ' + detail,
        requestKey: signal.requestKey != null ? String(signal.requestKey) : null,
        tag: adapter.id === 'agent-teams' ? 'dtn-team-confirm-' + sessionId : 'dtn-adapter-confirm-' + adapter.id + '-' + sessionId,
      })
    }

    function clearConfirm(sessionId, source) {
      const src = source || null
      const gone = toasts.filter(function (t) {
        return t.type === 'confirm' && !t.demo && t.sessionId === sessionId && (t.source || null) === src
      })
      if (!gone.length) return
      toasts = toasts.filter(function (t) { return gone.indexOf(t) === -1 })
      for (const g of gone) {
        clearCollapseTimer(g.id)
        clearToastRemoval(g.id)
        safeClose(g.notif)
      }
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

      .dtn-headbtns{flex:0 0 auto;display:flex;align-items:center;gap:2px;margin:-2px -4px 0 0;}
      .dtn-close,.dtn-collapse{flex:0 0 auto;width:22px;height:22px;display:flex;align-items:center;justify-content:center;border:0;padding:0;
        border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary,#8b939c);cursor:pointer;transition:background .15s,color .15s;}
      .dtn-close:hover,.dtn-collapse:hover{background:rgba(127,127,127,.16);color:var(--dsw-alias-label-primary,#1f2328);}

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

      /* ---- v2: fold state (Scheme A compact bar, 360 x 46, same card width) ---- */
      .dtn-card{transition:height .28s cubic-bezier(.2,.85,.25,1),opacity .18s ease,transform .18s ease,box-shadow .18s ease;}
      .dtn-card.dtn-leaving{opacity:0;pointer-events:none;transition:opacity .19s ease !important;}
      .dtn-card.dtn-collapsed{height:46px;padding:0;}
      .dtn-collapsed.dtn-card-done{border-radius:13px;}
      .dtn-collapsed.dtn-card-confirm{border-radius:11px;}
      .dtn-collapsed.dtn-card-error{border-radius:8px;}
      .dtn-card-error.dtn-collapsed::before{width:32px;height:5px;}
      .dtn-card.dtn-collapsed .dtn-brand,
      .dtn-card.dtn-collapsed .dtn-head,
      .dtn-card.dtn-collapsed .dtn-foot{display:none;}

      .dtn-mini{display:none;align-items:center;gap:8px;height:100%;width:100%;box-sizing:border-box;padding:0 10px 0 12px;}
      .dtn-card.dtn-collapsed .dtn-mini{display:flex;}
      .dtn-mini-brand{flex:0 0 auto;width:15px;height:13px;background-color:var(--dsw-alias-brand-primary,#4d6bfe);
        -webkit-mask:${BRAND_MASK} center/contain no-repeat;mask:${BRAND_MASK} center/contain no-repeat;}
      .dtn-mini-badge{flex:0 0 auto;width:22px;height:22px;display:flex;align-items:center;justify-content:center;position:relative;}
      .dtn-mini-badge svg{width:13px;height:13px;}
      .dtn-collapsed.dtn-card-done .dtn-mini-badge{border-radius:50%;background:linear-gradient(145deg,#34d399,#059669);color:#fff;
        box-shadow:0 5px 10px -4px rgba(5,150,105,.62),inset 0 1px 0 rgba(255,255,255,.35);}
      .dtn-collapsed.dtn-card-confirm .dtn-mini-badge{border-radius:6px;background:linear-gradient(145deg,#fde68a,#f59e0b);color:#3b2400;
        box-shadow:0 5px 10px -4px rgba(217,119,6,.62),inset 0 1px 0 rgba(255,255,255,.45);}
      .dtn-collapsed.dtn-card-error .dtn-mini-badge{border-radius:5px;background:rgba(220,38,38,.12);color:var(--dsw-alias-state-error-primary,#dc2626);
        border:1px solid rgba(220,38,38,.35);}
      .dtn-mini-word{flex:0 0 auto;font-size:12px;font-weight:650;white-space:nowrap;letter-spacing:.02em;}
      .dtn-collapsed.dtn-card-done .dtn-mini-word{color:var(--dsw-alias-state-success-primary,#047857);}
      .dtn-collapsed.dtn-card-confirm .dtn-mini-word{color:#b45309;}
      .dtn-collapsed.dtn-card-error .dtn-mini-word{color:var(--dsw-alias-state-error-primary,#dc2626);}
      .dtn-mini-title{flex:1 1 auto;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary,#57606a);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .dtn-mini-act{flex:0 0 auto;display:inline-flex;align-items:center;border:0;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;}
      .dtn-ma-done{padding:2px 9px;border-radius:999px;background:rgba(16,185,129,.15);color:var(--dsw-alias-state-success-primary,#047857);border:1px solid rgba(16,185,129,.28);}
      .dtn-ma-confirm{padding:3px 10px;border-radius:8px;background:linear-gradient(180deg,#fbbf24,#f59e0b);color:#3b2400;font-weight:650;
        box-shadow:0 4px 9px -3px rgba(217,119,6,.58),inset 0 1px 0 rgba(255,255,255,.45);}
      .dtn-ma-error{padding:2px 9px;border-radius:6px;background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;}
      .dtn-mini-btn{flex:0 0 auto;width:22px;height:22px;display:flex;align-items:center;justify-content:center;border:0;padding:0;
        border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary,#8b939c);cursor:pointer;transition:background .15s,color .15s;}
      .dtn-mini-btn:hover{background:rgba(127,127,127,.16);color:var(--dsw-alias-label-primary,#1f2328);}
      .dtn-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px;}
      .dtn-mini-btn:focus-visible,.dtn-close:focus-visible,.dtn-collapse:focus-visible{outline:1px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:1px;}
      @media (max-width:330px){
        .dtn-mini{gap:6px;padding:0 8px 0 10px;}
        .dtn-mini-expand{display:none;}
      }

      @keyframes dtnInDone{from{opacity:0;transform:translateY(14px) scale(.98);}to{opacity:1;transform:translateY(0) scale(1);}}
      @keyframes dtnInConfirm{from{opacity:0;transform:translateY(10px) scale(.9);}to{opacity:1;transform:translateY(0) scale(1);}}
      @keyframes dtnInError{0%{opacity:0;transform:translateX(0);}25%{opacity:1;transform:translateX(-6px);}50%{transform:translateX(5px);}68%{transform:translateX(-3px);}84%{transform:translateX(2px);}100%{opacity:1;transform:translateX(0);}}
      @keyframes dtnPulse{0%{transform:scale(.94);opacity:.75;}70%{transform:scale(1.16);opacity:0;}100%{transform:scale(1.16);opacity:0;}}

      @media (prefers-reduced-motion: reduce){
        .dtn-card{animation:none !important;transition:none !important;}
        .dtn-card-confirm .dtn-badge::after{animation:none !important;opacity:.4;}
        .dtn-action,.dtn-arrow,.dtn-read,.dtn-close,.dtn-collapse,.dtn-mini-btn,.dtn-mini-act{transition:none;}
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

    function kindWord(type) {
      return TX.words[type] || type
    }

    // v2 card: expanded face (v0.1.6 look + manual fold button) and the
    // Scheme A compact bar. Both faces are always in the tree; CSS switches
    // them with `.dtn-collapsed` so the height transition can animate.
    // Interaction model:
    //   expanded  -> click card = open session (primary action)
    //   collapsed -> click bar  = expand and restart the 60s countdown
    //   mini action / close buttons always stopPropagation and do the same
    //   thing as their expanded-card counterparts.
    function ReminderCard(props) {
      const t = props.t
      const collapsed = !!t.collapsed
      const ariaLabel = collapsed
        ? TX.collapsedAria.replace('%WORD%', kindWord(t.type)).replace('%SESSION%', t.title || TX.app)
        : undefined
      const sessionText = (t.demo ? TX.previewBadge + ' · ' : '') + (t.title || TX.app)
      return h('div', {
        className: 'dtn-card dtn-card-' + t.type + (collapsed ? ' dtn-collapsed' : '') + (t.leaving ? ' dtn-leaving' : ''),
        role: t.type === 'done' ? 'status' : 'alert',
        'aria-live': t.type === 'done' ? 'polite' : 'assertive',
        'aria-expanded': collapsed ? 'false' : 'true',
        'aria-label': ariaLabel,
        tabIndex: 0,
        onClick: function () {
          if (collapsed) expandToast(t.id)
          else primaryAction(t)
        },
        onKeyDown: function (e) {
          if (!e) return
          const k = e.key
          if (k !== 'Enter' && k !== ' ' && k !== 'Spacebar') return
          // Only the card itself; keys pressed on inner buttons belong to them.
          if (e.target && e.currentTarget && e.target !== e.currentTarget) return
          if (typeof e.preventDefault === 'function') e.preventDefault()
          if (collapsed) expandToast(t.id)
          else primaryAction(t)
        },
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
          h('span', { className: 'dtn-headbtns' },
            h('button', {
              type: 'button',
              className: 'dtn-collapse',
              'aria-label': TX.fold,
              title: TX.foldShort,
              onClick: function (e) { e.stopPropagation(); foldToast(t.id) },
            },
              h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
                h('path', { d: 'M2.5 4.5l3.5 3.5 3.5-3.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' })
              )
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
        ),
        // Scheme A compact bar.
        h('div', { className: 'dtn-mini', 'aria-hidden': collapsed ? undefined : 'true' },
          h('span', { className: 'dtn-mini-brand', role: 'img', 'aria-label': TX.brand, title: TX.brand }),
          h('span', { className: 'dtn-mini-badge' }, h(ReminderIcon, { type: t.type })),
          h('span', { className: 'dtn-mini-word' }, kindWord(t.type)),
          h('span', { className: 'dtn-mini-title', title: sessionText }, sessionText),
          t.actionLabel ? h('button', {
            type: 'button',
            className: 'dtn-mini-act dtn-ma-' + t.type,
            'aria-label': t.actionLabel,
            title: t.actionLabel,
            onClick: function (e) { e.stopPropagation(); primaryAction(t) },
          }, t.actionLabel) : null,
          h('button', {
            type: 'button',
            className: 'dtn-mini-btn dtn-mini-expand',
            'aria-label': TX.expand,
            title: TX.expand,
            onClick: function (e) { e.stopPropagation(); expandToast(t.id) },
          },
            h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
              h('path', { d: 'M2.5 7.5l3.5-3.5 3.5 3.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' })
            )
          ),
          h('button', {
            type: 'button',
            className: 'dtn-mini-btn dtn-mini-close',
            'aria-label': TX.close,
            title: TX.close,
            onClick: function (e) { e.stopPropagation(); removeToast(t.id) },
          },
            h('svg', { width: 11, height: 11, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
              h('path', { d: 'M2.5 2.5l7 7M9.5 2.5l-7 7', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' })
            )
          )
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
          h('div', { className: 'dtn-set-row' },
            h('div', null,
              h('div', { className: 'dtn-set-row-label' }, TX.settings.autoCollapse),
              h('div', { className: 'dtn-set-hint' }, TX.settings.autoCollapseHint)
            ),
            h(Switch, {
              checked: p.autoCollapse,
              onChange: function (v) { setPref('autoCollapse', v) },
              label: TX.settings.autoCollapse,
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
    //
    // v2 waiting detection. Two channels feed the same confirmation cards:
    //
    //   core      ctx.uiSession.sessionStatus.pendingInteraction. This is the
    //             DSH protocol itself, so any plugin whose approval / question
    //             is routed through the core pending interaction is covered
    //             automatically (including future kinds). It always has
    //             priority: while a core pending exists for a session, adapters
    //             are not probed for it and an adapter can never raise a second
    //             confirmation card.
    //   adapters  Explicit, declarative, read-only GET probes for plugins that
    //             keep their waiting state in a private route. `agent-teams` is
    //             built in (the v0.1.6 logic moved here); any other plugin opts
    //             in via window.dshTaskNotify.registerWaitingAdapter(descriptor).
    //
    // WaitingSignal = {
    //   state: 'needs-user' | 'busy' | 'idle' | 'unknown',
    //   source: 'core' | adapterId,
    //   requestKey: string | null,   // identity of one concrete request / plan
    //   kind?, title?, detail?, osLabel?, eyebrow?  // optional card copy
    // }
    //   needs-user -> raise a confirm card once per requestKey
    //   busy       -> suppress done/error while work is still in progress
    //   idle       -> clear an adapter confirm card; done/error may be announced
    //   unknown    -> fail-open: never suppresses done/error, never clears a card
    //
    // No route/package scanning and no text guessing happen anywhere: a plugin
    // that neither uses the core protocol nor registers an adapter is invisible.

    const TEAM_STATE_ENDPOINT = '/plugins/dsh-agent-teams/state'
    const WAITING_STATES = ['needs-user', 'busy', 'idle', 'unknown']
    const ADAPTER_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
    const RESERVED_ADAPTER_IDS = ['core', 'team', 'agent-teams']
    const DEFAULT_ADAPTER_TIMEOUT_MS = 2500
    const DEFAULT_ADAPTER_MAX_BYTES = 64 * 1024
    const MAX_ADAPTER_TIMEOUT_MS = 5000
    const MAX_ADAPTER_MAX_BYTES = 256 * 1024
    const NEEDS_USER_FALLBACK_KEY = '#needs-user'

    // Explicit adapter registry (per window / per client module instance).
    const adapters = new Map()
    // ETag cache for conditional polling GETs, keyed adapterId + NUL + sessionId.
    const etagCache = new Map()
    // Set by the running engine so late registrations/unregistrations re-arm polling.
    let adapterChangeHook = null

    function isPlainObject(v) {
      return !!v && typeof v === 'object' && !Array.isArray(v)
    }

    function unknownSignal(adapterId, sessionId) {
      return { state: 'unknown', source: adapterId, sessionId: sessionId || null, requestKey: null }
    }

    // Only same-origin, origin-relative paths. Rejects absolute URLs, protocol-
    // relative URLs, embedded queries/fragments, backslashes, percent-encoding
    // and directory traversal. The engine always issues GET without a body.
    function assertSameOriginReadEndpoint(endpoint) {
      if (typeof endpoint !== 'string' || endpoint.length === 0) {
        throw new TypeError('[dsh-notify-cards] waiting adapter endpoint must be a non-empty relative path')
      }
      if (endpoint.length > 256) throw new TypeError('[dsh-notify-cards] waiting adapter endpoint is too long')
      if (endpoint.charAt(0) !== '/' || endpoint.charAt(1) === '/') {
        throw new TypeError('[dsh-notify-cards] waiting adapter endpoint must be a same-origin relative path starting with "/"')
      }
      if (/[\\?#%\s\u0000-\u001f\u007f]/.test(endpoint)) {
        throw new TypeError('[dsh-notify-cards] waiting adapter endpoint must not contain a query, fragment, backslash, percent-encoding or whitespace')
      }
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(endpoint)) {
        throw new TypeError('[dsh-notify-cards] waiting adapter endpoint must not be an absolute URL')
      }
      const parts = endpoint.split('/')
      for (const part of parts) {
        if (part === '..' || part === '.') {
          throw new TypeError('[dsh-notify-cards] waiting adapter endpoint must not traverse directories')
        }
      }
      return endpoint
    }

    const QUERY_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

    function normalizeAdapterQuery(query) {
      if (query == null) return { session: '{sessionId}' }
      if (typeof query === 'function') return query
      if (!isPlainObject(query)) throw new TypeError('[dsh-notify-cards] waiting adapter query must be a plain object, a function or omitted')
      const out = {}
      const keys = Object.keys(query)
      if (keys.length > 12) throw new TypeError('[dsh-notify-cards] waiting adapter query has too many parameters')
      for (const k of keys) {
        if (!QUERY_KEY_RE.test(k)) throw new TypeError('[dsh-notify-cards] waiting adapter query parameter name is invalid: ' + k)
        const v = query[k]
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
          throw new TypeError('[dsh-notify-cards] waiting adapter query values must be strings, numbers or booleans: ' + k)
        }
        out[k] = String(v)
      }
      return out
    }

    // Declarative descriptor validation. Invalid descriptors are rejected
    // synchronously (throw) so a broken integration fails at its call site
    // instead of silently polling something else.
    function normalizeWaitingAdapter(raw, builtIn) {
      if (!isPlainObject(raw)) throw new TypeError('[dsh-notify-cards] waiting adapter descriptor must be an object')
      const id = raw.id
      if (typeof id !== 'string' || !ADAPTER_ID_RE.test(id)) {
        throw new TypeError('[dsh-notify-cards] waiting adapter id must match ' + ADAPTER_ID_RE + ' (2-32 lowercase letters, digits or hyphens)')
      }
      if (!builtIn && RESERVED_ADAPTER_IDS.indexOf(id) !== -1) throw new TypeError('[dsh-notify-cards] waiting adapter id is reserved: ' + id)
      if (adapters.has(id)) throw new Error('[dsh-notify-cards] waiting adapter id already registered: ' + id)
      if (raw.method != null) {
        if (typeof raw.method !== 'string' || raw.method.toUpperCase() !== 'GET') {
          throw new TypeError('[dsh-notify-cards] waiting adapters may only use GET: ' + id)
        }
      }
      if (raw.body != null || raw.headers != null) {
        throw new TypeError('[dsh-notify-cards] waiting adapters are declarative read-only descriptors; body/headers are not allowed: ' + id)
      }
      const endpoint = assertSameOriginReadEndpoint(raw.endpoint)
      const query = normalizeAdapterQuery(raw.query)
      if (typeof raw.classify !== 'function') throw new TypeError('[dsh-notify-cards] waiting adapter needs a classify(body, ctx) function: ' + id)
      if (raw.select != null && typeof raw.select !== 'function') throw new TypeError('[dsh-notify-cards] waiting adapter select must be a function when present: ' + id)
      let timeoutMs = DEFAULT_ADAPTER_TIMEOUT_MS
      if (raw.timeoutMs != null) {
        const n = Number(raw.timeoutMs)
        if (!isFinite(n)) throw new TypeError('[dsh-notify-cards] waiting adapter timeoutMs must be a number: ' + id)
        timeoutMs = Math.max(500, Math.min(MAX_ADAPTER_TIMEOUT_MS, n))
      }
      let maxBytes = DEFAULT_ADAPTER_MAX_BYTES
      if (raw.maxBytes != null) {
        const n = Number(raw.maxBytes)
        if (!isFinite(n)) throw new TypeError('[dsh-notify-cards] waiting adapter maxBytes must be a number: ' + id)
        maxBytes = Math.max(1024, Math.min(MAX_ADAPTER_MAX_BYTES, n))
      }
      return {
        id: id,
        method: 'GET',
        endpoint: endpoint,
        query: query,
        classify: raw.classify,
        select: raw.select || null,
        timeoutMs: timeoutMs,
        maxBytes: maxBytes,
        // Custom adapters always use their own id as the card source. Only the
        // built-in AgentTeams adapter keeps the historical 'team' marker.
        cardSource: builtIn && typeof raw.cardSource === 'string' && ADAPTER_ID_RE.test(raw.cardSource) ? raw.cardSource : id,
      }
    }

    function buildAdapterUrl(adapter, sessionId) {
      let query = adapter.query
      if (typeof query === 'function') query = query(String(sessionId))
      if (!isPlainObject(query)) throw new TypeError('[dsh-notify-cards] waiting adapter query function must return a plain object')
      const keys = Object.keys(query)
      if (keys.length > 12) throw new TypeError('[dsh-notify-cards] waiting adapter query has too many parameters')
      let url = adapter.endpoint
      let first = true
      for (const k of keys) {
        if (!QUERY_KEY_RE.test(k)) throw new TypeError('[dsh-notify-cards] waiting adapter query parameter name is invalid: ' + k)
        const v = query[k]
        if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
          throw new TypeError('[dsh-notify-cards] waiting adapter query values must be strings, numbers or booleans: ' + k)
        }
        const full = String(v).split('{sessionId}').join(String(sessionId))
        url += (first ? '?' : '&') + encodeURIComponent(k) + '=' + encodeURIComponent(full)
        first = false
      }
      return url
    }

    function registerWaitingAdapter(descriptor) {
      const adapter = normalizeWaitingAdapter(descriptor, false)
      adapters.set(adapter.id, adapter)
      if (adapterChangeHook) { try { adapterChangeHook() } catch (e) {} }
      let active = true
      return function unregisterWaitingAdapter() {
        if (!active) return
        active = false
        if (adapters.get(adapter.id) !== adapter) return
        adapters.delete(adapter.id)
        const prefix = adapter.id + '\u0000'
        for (const key of Array.from(etagCache.keys())) {
          if (key.indexOf(prefix) === 0) etagCache.delete(key)
        }
        if (adapterChangeHook) { try { adapterChangeHook() } catch (e) {} }
      }
    }

    // ---- AgentTeams: the one built-in adapter (v0.1.6 semantics kept) --------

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

    // Built-in classifier: the AgentTeams state view must be an object with a
    // `teams` array (schema check); anything else is 'unknown' (fail-open).
    function agentTeamsSignal(body) {
      if (!isPlainObject(body) || !Array.isArray(body.teams)) return { state: 'unknown' }
      const cls = classifyAgentTeams(body.teams)
      if (cls.mode === 'confirm') {
        const key = String(cls.team.teamId || cls.team.name || '') + '|' + String(cls.team.planReviewState || 'awaiting_review')
        return {
          state: 'needs-user',
          requestKey: key,
          kind: 'plan-review',
          eyebrow: TX.teamPlan.eyebrow,
          title: TX.teamPlan.heading,
          detail: TX.teamPlan.detail,
          osLabel: TX.teamPlan.osLabel,
        }
      }
      if (cls.mode === 'suppress') return { state: 'busy' }
      return { state: 'idle' }
    }

    // ---- declarative GET transport + response validation --------------------

    function responseHeader(res, name) {
      try {
        if (res && res.headers) {
          if (typeof res.headers.get === 'function') {
            const v = res.headers.get(name)
            if (v != null) return String(v)
          }
          const lower = name.toLowerCase()
          if (res.headers[lower] != null) return String(res.headers[lower])
          if (res.headers[name] != null) return String(res.headers[name])
        }
      } catch (e) {}
      return null
    }

    function approxBytes(text) {
      try { if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length } catch (e) {}
      return text.length * 3
    }

    // ---- bounded streaming body reader --------------------------------------
    // A Fetch Body is read chunk by chunk. The decoded size guard only runs
    // after res.text() would have buffered the whole response, so an adapter
    // with maxBytes must enforce the bound while reading. Raw chunk bytes are
    // counted and buffered only up to maxBytes; the TextDecoder fast path (or
    // the small UTF-8 fallback below) runs once at the end, so multi-byte code
    // points split across chunks decode correctly.
    function encodeUtf8Text(text) {
      try { if (typeof TextEncoder === 'function') return new TextEncoder().encode(text) } catch (e) {}
      const out = []
      for (let i = 0; i < text.length; i++) {
        let cp = text.charCodeAt(i)
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < text.length) {
          const lo = text.charCodeAt(i + 1)
          if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); i++ }
          else cp = 0xFFFD
        } else if (cp >= 0xDC00 && cp <= 0xDFFF) cp = 0xFFFD
        if (cp < 0x80) out.push(cp)
        else if (cp < 0x800) out.push(0xC0 | (cp >> 6), 0x80 | (cp & 63))
        else if (cp < 0x10000) out.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
        else out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
      }
      return new Uint8Array(out)
    }

    function decodeUtf8Bytes(bytes) {
      try { if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(bytes) } catch (e) {}
      let out = ''
      let i = 0
      while (i < bytes.length) {
        const b0 = bytes[i]
        if (b0 < 0x80) { out += String.fromCharCode(b0); i++; continue }
        let cp = 0
        let extra = 0
        let min = 0
        if ((b0 & 0xE0) === 0xC0) { cp = b0 & 0x1F; extra = 1; min = 0x80 }
        else if ((b0 & 0xF0) === 0xE0) { cp = b0 & 0x0F; extra = 2; min = 0x800 }
        else if ((b0 & 0xF8) === 0xF0) { cp = b0 & 0x07; extra = 3; min = 0x10000 }
        else { out += '\uFFFD'; i++; continue }
        if (i + extra >= bytes.length) { out += '\uFFFD'; i++; continue }
        let valid = true
        for (let j = 1; j <= extra; j++) {
          const b = bytes[i + j]
          if ((b & 0xC0) !== 0x80) { valid = false; break }
          cp = (cp << 6) | (b & 0x3F)
        }
        if (!valid || cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
          out += '\uFFFD'; i++; continue
        }
        out += String.fromCodePoint(cp)
        i += extra + 1
      }
      return out
    }

    function bodyChunkToBytes(chunk) {
      if (typeof chunk === 'string') return encodeUtf8Text(chunk)
      try {
        if (chunk && typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(chunk)) {
          const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          const copy = new Uint8Array(view.byteLength)
          copy.set(view)
          return copy
        }
        if (chunk && typeof chunk.byteLength === 'number' && Object.prototype.toString.call(chunk) === '[object ArrayBuffer]') {
          return new Uint8Array(chunk)
        }
      } catch (e) {}
      return null
    }

    // Strict Content-Length: only a non-negative decimal integer is valid.
    // Empty, signed, fractional, exponent, multi-valued or otherwise malformed
    // values are rejected (fail-open to unknown) rather than ignored. A declared
    // length above maxBytes is refused before reading the body.
    function contentLengthWithinLimit(res, maxBytes) {
      const raw = responseHeader(res, 'content-length')
      if (raw == null) return true
      const lenText = String(raw).trim()
      if (!/^\d+$/.test(lenText)) return false
      // Keep absurd digit strings from losing precision (maxBytes <= 256 KiB).
      if (lenText.length > 16) return false
      const declared = Number(lenText)
      if (!isFinite(declared) || declared > maxBytes) return false
      return true
    }

    // Turn a classifier's return value into a validated WaitingSignal. Unknown
    // shapes/states are rejected (null) so they are treated as 'unknown'.
    function normalizeAdapterSignal(raw, adapter, sessionId) {
      let value = raw
      if (typeof value === 'string') value = { state: value }
      if (!isPlainObject(value)) return null
      if (WAITING_STATES.indexOf(value.state) === -1) return null
      const out = { state: value.state, source: adapter.id, sessionId: sessionId, requestKey: null }
      if (value.requestKey != null) out.requestKey = String(value.requestKey).slice(0, 200)
      if (typeof value.kind === 'string' && value.kind) out.kind = value.kind.slice(0, 64)
      if (typeof value.title === 'string' && value.title.trim()) out.title = truncate(value.title, 120)
      if (typeof value.detail === 'string' && value.detail.trim()) out.detail = truncate(value.detail, 200)
      if (typeof value.osLabel === 'string' && value.osLabel.trim()) out.osLabel = truncate(value.osLabel, 40)
      if (typeof value.eyebrow === 'string' && value.eyebrow.trim()) out.eyebrow = truncate(value.eyebrow, 40)
      return out
    }

    // Issues one read-only GET for an adapter/session pair and resolves (never
    // rejects) with { status: 'ok' | 'not-modified' | 'unknown', signal? }.
    // - conditional: true only for polling, where ETag / If-None-Match saves
    //   bandwidth. Turn-end gates and baseline probes always read fresh state.
    //   The cache maps adapterId+NUL+sessionId -> { tag, signal }. It is written
    //   only by the poll loop after the answer is accepted for the current card
    //   generation, so discarded/stale responses can never poison later reads.
    // - timeout (adapter.timeoutMs), Content-Length, streaming size bound and
    //   schema are all bounded; every failure degrades to 'unknown' (fail-open).
    function readAdapterSignal(adapter, sessionId, options) {
      return new Promise(function (resolve) {
        let settled = false
        let ctrl = null
        let timer = 0
        let activeReader = null
        function unknownResult() {
          return { status: 'unknown', signal: unknownSignal(adapter.id, sessionId) }
        }
        function finish(result) {
          if (settled) return
          settled = true
          if (timer) { try { clearTimeout(timer) } catch (e) {} timer = 0 }
          resolve(result)
        }
        function fail() { finish(unknownResult()) }
        // Stop an in-progress body read immediately (timeout / caller abort).
        // Cancelling the reader releases the stream; aborting the controller
        // also tears down the underlying request where the runtime supports it.
        function cancelActiveReader() {
          const reader = activeReader
          activeReader = null
          if (reader) {
            try {
              const p = reader.cancel()
              if (p && typeof p.catch === 'function') p.catch(function () {})
            } catch (e) {}
          }
          try { if (ctrl) ctrl.abort() } catch (e) {}
        }

        let fetchFn = null
        try { fetchFn = typeof fetch === 'function' ? fetch : null } catch (e) {}
        if (!fetchFn) { fail(); return }
        let url = ''
        try { url = buildAdapterUrl(adapter, sessionId) } catch (e) { fail(); return }
        const key = adapter.id + '\u0000' + sessionId
        const conditional = !!(options && options.conditional)
        const cachedEntry = conditional ? (etagCache.get(key) || null) : null
        const cachedTag = cachedEntry && typeof cachedEntry.tag === 'string' && cachedEntry.tag ? cachedEntry.tag : null
        try { if (typeof AbortController === 'function') ctrl = new AbortController() } catch (e) {}
        try {
          timer = setTimeout(function () {
            cancelActiveReader()
            finish(unknownResult())
          }, adapter.timeoutMs)
          unrefTimer(timer)
        } catch (e) {}

        function classifyBody(body, etag) {
          try {
            let selected = body
            if (typeof adapter.select === 'function') {
              selected = adapter.select(body, { sessionId: sessionId, adapterId: adapter.id })
            }
            const raw = adapter.classify(selected, { sessionId: sessionId, adapterId: adapter.id })
            const signal = normalizeAdapterSignal(raw, adapter, sessionId)
            if (!signal) return unknownResult()
            return { status: 'ok', signal: signal, etag: etag || null }
          } catch (e) {
            return unknownResult()
          }
        }

        // Streamed body: bytes are counted as chunks arrive; exceeding maxBytes
        // cancels the reader and aborts the request without reading one more
        // chunk, and without ever buffering/parsing the oversized payload.
        function readStreaming(res, etag) {
          let reader = null
          try { reader = res.body.getReader() } catch (e) {
            try { if (ctrl) ctrl.abort() } catch (err) {}
            return unknownResult()
          }
          if (!reader || typeof reader.read !== 'function') {
            try { if (reader && typeof reader.cancel === 'function') reader.cancel() } catch (e) {}
            try { if (ctrl) ctrl.abort() } catch (e) {}
            return unknownResult()
          }
          activeReader = reader
          const parts = []
          let total = 0
          function abortStream() {
            if (activeReader === reader) activeReader = null
            try {
              const p = reader.cancel()
              if (p && typeof p.catch === 'function') p.catch(function () {})
            } catch (e) {}
            try { if (ctrl) ctrl.abort() } catch (e) {}
            return unknownResult()
          }
          function step() {
            return Promise.resolve().then(function () { return reader.read() }).then(function (chunk) {
              if (settled) return unknownResult()
              if (!chunk || chunk.done === true) {
                if (activeReader === reader) activeReader = null
                let bytes
                if (parts.length === 1) {
                  bytes = parts[0]
                } else {
                  bytes = new Uint8Array(total)
                  let offset = 0
                  for (let i = 0; i < parts.length; i++) {
                    bytes.set(parts[i], offset)
                    offset += parts[i].byteLength
                  }
                }
                let text = ''
                try { text = decodeUtf8Bytes(bytes) } catch (e) { return unknownResult() }
                let body
                try { body = JSON.parse(text) } catch (e) { return unknownResult() }
                return classifyBody(body, etag)
              }
              const bytes = bodyChunkToBytes(chunk.value)
              if (!bytes) return abortStream()
              const nextTotal = total + bytes.byteLength
              if (nextTotal > adapter.maxBytes) return abortStream()
              total = nextTotal
              if (bytes.byteLength) parts.push(bytes)
              return step()
            }, function () {
              if (activeReader === reader) activeReader = null
              return unknownResult()
            })
          }
          return step().catch(function () {
            if (activeReader === reader) activeReader = null
            return unknownResult()
          })
        }

        // Reject a response before its body has been handed to a reader (bad
        // status, invalid/over-limit Content-Length, unknown body type) without
        // leaving the underlying request/connection open. Never reads or parses
        // the body; it only asks Fetch to cancel it and aborts the controller.
        function abandonResponse(res) {
          try {
            if (res && res.body && typeof res.body.cancel === 'function') {
              const pending = res.body.cancel()
              if (pending && typeof pending.catch === 'function') pending.catch(function () {})
            }
          } catch (e) {}
          try { if (ctrl) ctrl.abort() } catch (e) {}
          return unknownResult()
        }

        function handleResponse(res) {
          if (settled) return unknownResult()
          if (!res || typeof res !== 'object') return unknownResult()
          if (res.status === 304) {
            return (conditional && cachedEntry && cachedTag)
              ? { status: 'not-modified', signal: cachedEntry.signal || null, etag: cachedTag }
              : unknownResult()
          }
          if (res.ok === false) return abandonResponse(res)
          const ok = res.ok === true || (typeof res.status === 'number' && res.status >= 200 && res.status < 300)
          if (!ok) return abandonResponse(res)
          if (!contentLengthWithinLimit(res, adapter.maxBytes)) return abandonResponse(res)
          const etagRaw = responseHeader(res, 'etag')
          const etag = etagRaw && etagRaw.length ? etagRaw : null
          // Real Fetch responses always expose res.body. Prefer the stream so
          // the size bound is enforced while reading, never after buffering.
          if (res.body && typeof res.body.getReader === 'function') {
            return readStreaming(res, etag)
          }
          // A non-null body that cannot be streamed is refused rather than
          // passed to res.text()/res.json() (which would buffer it unbounded).
          if (res.body != null) {
            return abandonResponse(res)
          }
          // Legacy response-like objects without a Fetch Body (old fetch shims
          // and test doubles) keep a strict fallback: Content-Length was
          // validated above and the decoded text is re-checked below. This path
          // is never used for a real Fetch Response that carries a body.
          let reading = null
          if (typeof res.text === 'function') {
            reading = Promise.resolve().then(function () { return res.text() }).then(function (text) {
              if (settled) return unknownResult()
              if (typeof text !== 'string' || approxBytes(text) > adapter.maxBytes) return unknownResult()
              let body
              try { body = JSON.parse(text) } catch (e) { return unknownResult() }
              return classifyBody(body, etag)
            })
          } else if (typeof res.json === 'function') {
            reading = Promise.resolve().then(function () { return res.json() }).then(function (body) {
              if (settled) return unknownResult()
              let serialized = ''
              try { serialized = JSON.stringify(body) } catch (e) { return unknownResult() }
              if (typeof serialized !== 'string' || approxBytes(serialized) > adapter.maxBytes) return unknownResult()
              return classifyBody(body, etag)
            })
          } else {
            return unknownResult()
          }
          return reading.catch(function () { return unknownResult() })
        }

        let request
        try {
          const init = { method: 'GET', cache: 'no-store', credentials: 'same-origin' }
          if (ctrl) init.signal = ctrl.signal
          if (cachedTag) init.headers = { 'If-None-Match': cachedTag }
          request = fetchFn(url, init)
        } catch (e) { fail(); return }
        if (!request || typeof request.then !== 'function') { fail(); return }
        Promise.resolve(request)
          .then(function (res) { return handleResponse(res) })
          .then(function (result) { finish(result) })
          .catch(function () { cancelActiveReader(); fail() })
      })
    }

    // Built-in AgentTeams adapter registration (once per client module).
    ;(function registerBuiltinWaitingAdapters() {
      const builtin = normalizeWaitingAdapter({
        id: 'agent-teams',
        cardSource: 'team',
        endpoint: TEAM_STATE_ENDPOINT,
        query: { session: '{sessionId}', summary: '1' },
        timeoutMs: 2500,
        maxBytes: 128 * 1024,
        classify: agentTeamsSignal,
      }, true)
      adapters.set(builtin.id, builtin)
    })()

    // Explicit public extension point. Only this namespace is exposed; nothing
    // is auto-discovered.
    try {
      window.dshTaskNotify = {
        version: '0.2.1',
        registerWaitingAdapter: registerWaitingAdapter,
      }
    } catch (e) {}

    function startEngine(ctx) {
      boundSessions = ctx.sessions
      boundOpen = function (id) { ctx.uiWorkspace.openSession(id) }
      const status = ctx.uiSession.sessionStatus
      // prev: id -> { running, turn } (turn = last handled completedTurn)
      const prev = new Map()
      const lastPending = new Map()
      // v2: core request keys already announced (or auto-dismissed on return).
      // Keeps the same pending interaction from re-popping on reconnect/replay.
      const coreDigested = new Map()
      // A turn that finished while a confirmation was still on screen waits here.
      const deferred = new Map()
      let initialized = false
      let stopped = false
      let hostReady = true
      // After a page load/reconnect, DSH can deliver old sessions' status one
      // by one. A session whose first observed state is already "finished and
      // unread" is history from before this engine started, not a new run;
      // adopt such entries silently for a short baseline window so refreshing
      // the window never replays old completion popups.
      const STARTUP_BASELINE_MS = 6000
      let baselineUntil = Date.now() + STARTUP_BASELINE_MS
      const gateSeq = new Map()
      let gateEpoch = 0

      // ---- v2 waiting/polling state -------------------------------------
      const POLL_FAST_MS = 1500
      const POLL_DISCOVERY_MS = 10000
      const RECENT_MS = 60000
      const POLL_BACKOFF_BASE_MS = 1500
      const POLL_BACKOFF_MAX_MS = 12000
      // Consecutive failed reads after which the last known busy/needs-user
      // state is no longer trusted for scheduling or for deferring a done.
      const ADAPTER_UNKNOWN_AFTER_FAILURES = 3
      // key = adapterId + NUL + sessionId
      const adapterSignals = new Map()   // last known state per adapter+session ('unknown' after repeated failures)
      const adapterDigested = new Map()  // last needs-user digest (announced or auto-dismissed)
      // Monotonic observation generation per adapter+session. It advances on
      // every accepted known WaitingSignal (idle/busy/needs-user, including a
      // 304 replay) and also whenever a card generation is reset, retired or
      // auto-dismissed. In-flight reads (poll, gate, baseline) record it when
      // they start and must not apply an answer over a newer observation.
      const adapterEpochs = new Map()
      const recentSessions = new Map()   // sessionId -> last activity timestamp
      // Turn completions deferred because an adapter still reported "busy" at
      // turn end. Delivered once every adapter for the session reports idle.
      const busyDone = new Map()         // sessionId -> { failed, turn }
      const pollers = new Map()          // key -> poller record
      let pollTimer = null
      let away = false

      function keyOf(adapterId, sessionId) { return adapterId + '\u0000' + sessionId }
      function epochOf(key) { return adapterEpochs.get(key) || 0 }
      function bumpEpoch(key) { adapterEpochs.set(key, (adapterEpochs.get(key) || 0) + 1) }
      function markRecent(id) { if (id) recentSessions.set(id, Date.now()) }
      function cardSourceOf(adapter) { return adapter.cardSource || adapter.id }
      function fetchAvailable() { try { return typeof fetch === 'function' } catch (e) { return false } }
      function adapterIdOfKey(key) {
        const idx = key.indexOf('\u0000')
        return idx === -1 ? key : key.slice(0, idx)
      }
      function sessionIdOfKey(key) {
        const idx = key.indexOf('\u0000')
        return idx === -1 ? key : key.slice(idx + 1)
      }
      function docHidden() {
        try { return typeof document !== 'undefined' && document.visibilityState === 'hidden' } catch (e) { return false }
      }
      // Moving focus from the DSH page into an embedded iframe fires a window
      // 'blur' even though the document itself never lost focus (seen in Edge
      // with same-page iframes). That is not "leaving DSH": only a blur while
      // the document has actually lost focus counts as leaving. visibilitychange
      // to hidden remains an explicit leave signal.
      function isSamePageFrameFocus() {
        try {
          if (typeof document === 'undefined') return false
          if (typeof document.hasFocus !== 'function' || document.hasFocus() !== true) return false
          const active = document.activeElement
          if (!active) return false
          const tag = typeof active.tagName === 'string' ? active.tagName.toUpperCase() : ''
          return tag === 'IFRAME' || tag === 'FRAME'
        } catch (e) { return false }
      }

      function hasAdapterCard(adapter, sessionId) {
        const src = cardSourceOf(adapter)
        return toasts.some(function (t) {
          return t.type === 'confirm' && !t.demo && t.sessionId === sessionId && (t.source || null) === src
        })
      }

      // A new turn started or a new core pending interaction appeared: adapter
      // confirmations from the previous wait are no longer current. Only touch
      // adapters that actually hold a card/digest, so an in-flight poll is not
      // invalidated by unrelated status publishes.
      function resetAdapterConfirm(sessionId) {
        let changed = false
        for (const adapter of Array.from(adapters.values())) {
          const key = keyOf(adapter.id, sessionId)
          if (!adapterDigested.has(key) && !hasAdapterCard(adapter, sessionId)) continue
          adapterDigested.delete(key)
          // The validator/tag belongs to the confirmation generation that was
          // just retired: without this, a 304 could replay an old waiting state
          // and the next genuine plan review would never appear again.
          etagCache.delete(key)
          bumpEpoch(key)
          clearConfirm(sessionId, cardSourceOf(adapter))
          changed = true
        }
        return changed
      }

      // Apply one fresh, known WaitingSignal from an adapter. This is the only
      // place adapter confirm cards are announced or cleared.
      function handleAdapterSignal(adapter, sessionId, row, signal) {
        if (stopped || !signal) return
        const key = keyOf(adapter.id, sessionId)
        const state = signal.state
        if (state === 'unknown') return
        adapterSignals.set(key, state)
        // Every accepted known observation advances the observation generation,
        // even when it does not change a card or digest (idle -> busy, or a
        // repeated 304 replay). A gate/baseline read that started earlier is
        // then recognised as stale when it returns; otherwise an older idle
        // answer could overwrite a newer busy and release busyDone too early.
        bumpEpoch(key)
        // A fresh known answer proves the adapter reachable again: reset any
        // poll backoff and let the scheduler decide the cadence from this state.
        const knownPoller = pollers.get(key)
        if (knownPoller) knownPoller.fails = 0
        if (state === 'needs-user') {
          markRecent(sessionId)
          // A waiting confirmation takes over from a completion that was
          // deferred by an earlier "busy": do not add a stale done card later.
          busyDone.delete(sessionId)
          const digestValue = signal.requestKey != null ? String(signal.requestKey) : NEEDS_USER_FALLBACK_KEY
          if (adapterDigested.get(key) === digestValue) return
          if (!prefs.enabled) return
          adapterDigested.set(key, digestValue)
          // New waiting generation announced outside a poll (gate/baseline or
          // 304 replay): any older cached representation must not be replayed.
          etagCache.delete(key)
          announceAdapterConfirm(adapter, sessionId, row || rowOf(sessionId), signal)
          return
        }
        // busy or idle: this adapter no longer waits for the user. Clear a
        // stale adapter confirmation and reset the digest so a future request
        // (or a re-staged plan) can notify again.
        if (adapterDigested.has(key) || hasAdapterCard(adapter, sessionId)) {
          adapterDigested.delete(key)
          etagCache.delete(key)
          clearConfirm(sessionId, cardSourceOf(adapter))
        }
        if (state === 'busy') markRecent(sessionId)
        if (state === 'idle') flushBusyDone(sessionId)
      }

      // A completion (done or error) is never silently lost just because a
      // plugin was still busy when the turn ended: remember it and announce it
      // when every adapter watching that session no longer reports busy.
      function flushBusyDone(sessionId) {
        if (stopped || !prefs.enabled) return
        const pending = busyDone.get(sessionId)
        if (!pending) return
        // Only adapters that are still registered may defer a completion. A
        // state left behind by an unregistered adapter is stale by definition.
        for (const adapter of Array.from(adapters.values())) {
          if (adapterSignals.get(keyOf(adapter.id, sessionId)) === 'busy') return
        }
        busyDone.delete(sessionId)
        let current = null
        try { current = status.getSnapshot().get(sessionId) } catch (e) {}
        if (current && (current.running === true || current.pendingInteraction)) return
        const listSnap = listSnapshot()
        if (!listSnap || !Array.isArray(listSnap.ids) || listSnap.ids.indexOf(sessionId) === -1) return
        const row = (listSnap.byId && listSnap.byId[sessionId]) || null
        if (!row || row.origin === 'subagent') return
        if (hasCompletionCard(sessionId, pending.failed, pending.turn)) return
        announceCompletion(sessionId, row, pending.failed, pending.turn)
      }

      function hasCompletionCard(sessionId, failed, turn) {
        const type = failed ? 'error' : 'done'
        const key = typeof turn === 'number' && turn > 0 ? turn : null
        return toasts.some(function (t) {
          return !t.demo && t.type === type && t.sessionId === sessionId && sameTurnKey(t.turnKey, key)
        })
      }

      // The user came back to DSH: remember which pending signals were closed by
      // that return so polling does not immediately re-open the same card. This
      // never answers/approves anything and never touches DSH read state.
      const myLeaveHook = function (t) {
        if (!t || t.demo || t.type !== 'confirm') return
        const src = t.source || null
        if (src === null) {
          // Same fallback digest announceCoreOnce uses for a key-less pending.
          if (t.sessionId) coreDigested.set(t.sessionId, t.requestKey != null ? String(t.requestKey) : '#pending')
          return
        }
        for (const adapter of Array.from(adapters.values())) {
          if (cardSourceOf(adapter) !== src) continue
          const key = keyOf(adapter.id, t.sessionId)
          const value = t.requestKey != null ? String(t.requestKey) : NEEDS_USER_FALLBACK_KEY
          adapterDigested.set(key, value)
          bumpEpoch(key)
          break
        }
      }
      leaveHook = myLeaveHook

      // ---- polling state machine ----------------------------------------
      // A poller exists only while a session actually needs watching:
      //   fast (1.5s)      running session, or last known adapter state is
      //                    busy / needs-user, or an adapter confirm card is up
      //   discovery (10s)  a non-subagent root session with turn activity in
      //                    the last 60s (catches plans staged after turn end)
      // Core-pending sessions are never probed through adapters.
      function wantedPollMode(adapter, sessionId) {
        if (stopped || !prefs.enabled || !hostReady || !fetchAvailable()) return null
        const l = listSnapshot()
        if (!l || !Array.isArray(l.ids) || l.ids.indexOf(sessionId) === -1) return null
        const row = (l.byId && l.byId[sessionId]) || null
        if (!row || row.origin === 'subagent') return null
        let st = null
        try { st = status.getSnapshot().get(sessionId) } catch (e) {}
        if (st && st.pendingInteraction) return null
        if (st && st.running === true) return 'fast'
        const key = keyOf(adapter.id, sessionId)
        const known = adapterSignals.get(key)
        if (known === 'busy' || known === 'needs-user') return 'fast'
        if (hasAdapterCard(adapter, sessionId)) return 'fast'
        const recentAt = recentSessions.get(sessionId) || 0
        if (recentAt && Date.now() - recentAt < RECENT_MS) return 'discovery'
        return null
      }

      function intervalForMode(mode) { return mode === 'fast' ? POLL_FAST_MS : POLL_DISCOVERY_MS }

      function schedulePoll() {
        if (pollTimer !== null) {
          try { clearTimeout(pollTimer) } catch (e) {}
          pollTimer = null
        }
        if (stopped || !prefs.enabled || docHidden()) return
        let due = null
        for (const p of pollers.values()) {
          if (p.inFlight || p.nextAt == null) continue
          if (due === null || p.nextAt < due) due = p.nextAt
        }
        if (due === null) return
        const delay = Math.max(0, due - Date.now())
        try {
          pollTimer = unrefTimer(setTimeout(pollTick, delay))
        } catch (e) { pollTimer = null }
      }

      function pollTick() {
        pollTimer = null
        if (stopped || !prefs.enabled || docHidden()) return
        const now = Date.now()
        const due = []
        for (const p of Array.from(pollers.values())) {
          if (!p.inFlight && p.nextAt != null && p.nextAt <= now + 1) due.push(p)
        }
        for (const p of due) startPoll(p)
        schedulePoll()
      }

      function refreshPolling() {
        if (stopped) return
        try {
          const ids = listSnapshot().ids
          for (const [key, p] of Array.from(pollers.entries())) {
            if (!adapters.has(p.adapterId) || !Array.isArray(ids) || ids.indexOf(p.sessionId) === -1) pollers.delete(key)
          }
          if (!prefs.enabled) {
            pollers.clear()
          } else if (Array.isArray(ids)) {
            const now = Date.now()
            // Expired discovery hints must not keep a poller alive.
            for (const [rid, at] of Array.from(recentSessions.entries())) {
              if (now - at >= RECENT_MS) recentSessions.delete(rid)
            }
            for (const adapter of Array.from(adapters.values())) {
              for (const id of ids) {
                const mode = wantedPollMode(adapter, id)
                const key = keyOf(adapter.id, id)
                const p = pollers.get(key)
                if (!mode) {
                  if (p) pollers.delete(key)
                  continue
                }
                if (!p) {
                  // New poller: first probe after one interval (never inside
                  // the synchronous status publish / microtask window).
                  pollers.set(key, { key: key, adapterId: adapter.id, sessionId: id, inFlight: false, fails: 0, nextAt: now + intervalForMode(mode) })
                } else if (!p.inFlight) {
                  const base = now + intervalForMode(mode)
                  // Routine status/list publishes may bring a healthy poller
                  // forward to the current cadence, but must never shorten an
                  // active failure backoff. Only a successful probe (fails=0)
                  // or a fresh poller may use the base interval again.
                  if (p.nextAt == null || (p.fails === 0 && p.nextAt > base)) p.nextAt = base
                }
              }
            }
          }
        } catch (e) {}
        schedulePoll()
      }

      // A failed / unknown / timed-out probe is fail-open: it must never block
      // a completion forever. The first couple of failures only back off; once
      // the adapter has stayed unreachable for several consecutive polls its
      // last known 'busy' / 'needs-user' hint is no longer trusted for
      // scheduling, so a completion waiting behind a ghost 'busy' is released.
      // Visible cards and announcement digests are preserved (no flicker, no
      // duplicate reminder); a later successful probe restores the real state.
      function noteAdapterFailure(adapter, sessionId, p) {
        if (stopped) return
        p.fails = Math.min((p.fails || 0) + 1, 6)
        if (p.fails < ADAPTER_UNKNOWN_AFTER_FAILURES) return
        const key = keyOf(adapter.id, sessionId)
        const known = adapterSignals.get(key)
        if (known === 'busy' || known === 'needs-user') {
          adapterSignals.set(key, 'unknown')
          // Demotion is a new local observation too: an in-flight read that
          // started before it must not revive the stale hint it carried.
          bumpEpoch(key)
        }
        try { flushBusyDone(sessionId) } catch (e) {}
      }

      function startPoll(p) {
        if (stopped || p.inFlight) return
        const adapter = adapters.get(p.adapterId)
        if (!adapter) { pollers.delete(p.key); return }
        p.inFlight = true
        p.nextAt = null
        const epochAtStart = epochOf(p.key)
        readAdapterSignal(adapter, p.sessionId, { conditional: true }).then(function (result) {
          if (stopped) return
          p.inFlight = false
          if (pollers.get(p.key) !== p) { schedulePoll(); return }
          if (adapters.get(p.adapterId) !== adapter) { pollers.delete(p.key); schedulePoll(); return }
          let failed = false
          if (result && result.status === 'ok') {
            const signal = result.signal
            if (!signal || signal.state === 'unknown') {
              failed = true
            } else {
              p.fails = 0
              if (epochAtStart === epochOf(p.key)) {
                handleAdapterSignal(adapter, p.sessionId, rowOf(p.sessionId), signal)
                // Cache only representations that belong to the current
                // observation generation. handleAdapterSignal advances the
                // generation, but the tag still describes this fresh answer.
                if (result.etag) etagCache.set(p.key, { tag: result.etag, signal: signal })
                else etagCache.delete(p.key)
              } else {
                // A newer observation (gate busy, announce, removal, failure
                // demotion, ...) landed while this poll was in flight. Ignore
                // the stale signal completely and retire its validator so the
                // next poll reads fresh state unconditionally instead of
                // replaying an old representation through a conditional GET.
                etagCache.delete(p.key)
              }
            }
          } else if (result && result.status === 'not-modified') {
            // 304: the server says the representation still matches the tag we
            // sent. Replay the cached signal for the current observation
            // generation only. A stale replay, or a 304 without a replayable
            // cached signal, drops the validator so the next poll reads fresh.
            p.fails = 0
            if (epochAtStart === epochOf(p.key) && result.signal && result.signal.state !== 'unknown') {
              handleAdapterSignal(adapter, p.sessionId, rowOf(p.sessionId), result.signal)
            } else {
              etagCache.delete(p.key)
            }
          } else {
            failed = true
          }
          if (failed) noteAdapterFailure(adapter, p.sessionId, p)
          const mode = wantedPollMode(adapter, p.sessionId)
          if (!mode) { pollers.delete(p.key); schedulePoll(); return }
          let delay = intervalForMode(mode)
          if (failed) {
            delay = Math.max(delay, Math.min(POLL_BACKOFF_BASE_MS * Math.pow(2, Math.max(0, p.fails - 1)), POLL_BACKOFF_MAX_MS))
          }
          p.nextAt = Date.now() + delay
          schedulePoll()
        }).catch(function () {
          if (stopped) return
          p.inFlight = false
          if (pollers.get(p.key) === p) {
            noteAdapterFailure(adapter, p.sessionId, p)
            const mode = wantedPollMode(adapter, p.sessionId)
            if (mode) {
              p.nextAt = Date.now() + Math.max(intervalForMode(mode), Math.min(POLL_BACKOFF_BASE_MS * Math.pow(2, Math.max(0, p.fails - 1)), POLL_BACKOFF_MAX_MS))
            } else pollers.delete(p.key)
          }
          schedulePoll()
        })
      }

      // Probe every watched session immediately (visibility/focus regained).
      function resumePollingNow() {
        if (stopped || !prefs.enabled || docHidden()) return
        const now = Date.now()
        for (const p of pollers.values()) {
          if (!p.inFlight) p.nextAt = now
        }
        schedulePoll()
      }

      function onWindowBlur() {
        if (stopped || docHidden()) return
        // A focus move into a same-page iframe keeps the document focused and
        // is not a leave; every real blur (document.hasFocus() false) is.
        if (isSamePageFrameFocus()) return
        away = true
      }
      function isReminderTarget(e) {
        try {
          const target = e && e.target
          if (!target) return false
          if (typeof target.closest === 'function') return !!target.closest('.dtn-layer')
          const el = target.nodeType === 1 ? target : target.parentElement
          return !!(el && typeof el.closest === 'function' && el.closest('.dtn-layer'))
        } catch (e) { return false }
      }
      // v0.2.1: being in DSH is not only "blur then focus". A user can already
      // be in the window and click into a conversation or start typing while a
      // reminder is still on screen; that interaction means they are back and
      // working, so dismiss local cards just like a focus return. Clicks and
      // keys inside the reminder layer itself (已读 / × / 主操作 / 折叠) are
      // handled by the card and must not dismiss other cards here.
      function onUserActivity(e) {
        if (stopped || !toasts.length) return
        if (isReminderTarget(e)) return
        away = false
        try { autoDismissAll() } catch (e) {}
      }
      function onBecameVisible() {
        if (stopped) return
        if (away) {
          away = false
          try { autoDismissAll() } catch (e) {}
        }
        resumePollingNow()
      }
      function onWindowFocus() {
        if (!docHidden()) onBecameVisible()
      }
      function onVisibilityChange() {
        if (docHidden()) {
          away = true
          schedulePoll()
          return
        }
        onBecameVisible()
      }

      function onAdaptersChanged() {
        if (stopped) return
        // Unregistering (or replacing) an adapter retires all of its routing
        // state: last known signals, observation generations, cached validators
        // and pollers. Completions it was deferring as 'busy' are released so
        // a removed adapter can never silence a done/error forever.
        const flushIds = new Set()
        for (const key of Array.from(adapterSignals.keys())) {
          const aid = adapterIdOfKey(key)
          if (adapters.has(aid)) continue
          adapterSignals.delete(key)
          flushIds.add(sessionIdOfKey(key))
        }
        for (const key of Array.from(adapterEpochs.keys())) {
          if (!adapters.has(adapterIdOfKey(key))) adapterEpochs.delete(key)
        }
        for (const key of Array.from(adapterDigested.keys())) {
          // A retired adapter's "already announced / auto-dismissed" record
          // belongs to that adapter lifecycle. Re-registering the same id is
          // a fresh integration, so the same requestKey may notify again.
          if (!adapters.has(adapterIdOfKey(key))) adapterDigested.delete(key)
        }
        for (const key of Array.from(etagCache.keys())) {
          if (!adapters.has(adapterIdOfKey(key))) etagCache.delete(key)
        }
        for (const [key, p] of Array.from(pollers.entries())) {
          if (!adapters.has(p.adapterId)) pollers.delete(key)
        }
        for (const id of flushIds) {
          try { flushBusyDone(id) } catch (e) {}
        }
        refreshPolling()
      }
      adapterChangeHook = onAdaptersChanged

      function onPrefsChanged(key, value) {
        if (stopped) return
        if (key === 'enabled') refreshPolling()
      }
      prefListeners.add(onPrefsChanged)

      // ---- turn-end gate -------------------------------------------------
      // A turn ended. Ask every registered adapter for this session before
      // deciding what the reminder is:
      //   needs-user -> adapter confirm card(s), no done/error card
      //   busy       -> still internal work, stay silent
      //   idle / unknown / timeout / error -> announce done or error (fail-open)
      // The gate's GET is always independent of the polling ring (fresh state).
      function deliverCompletion(sessionId, row, failed, turn) {
        if (stopped || !prefs.enabled) return
        markRecent(sessionId)
        const list = Array.from(adapters.values())
        if (!fetchAvailable() || !list.length) { announceCompletion(sessionId, row, failed, turn); return }
        const seq = (gateSeq.get(sessionId) || 0) + 1
        gateSeq.set(sessionId, seq)
        const epoch = gateEpoch
        const startEpochs = list.map(function (adapter) { return epochOf(keyOf(adapter.id, sessionId)) })
        Promise.all(list.map(function (adapter) {
          return readAdapterSignal(adapter, sessionId, { conditional: false })
        })).then(function (results) {
          if (stopped || !prefs.enabled) return
          if (epoch !== gateEpoch || (gateSeq.get(sessionId) || 0) !== seq) return
          let current = null
          try { current = status.getSnapshot().get(sessionId) } catch (e) {}
          if (current && (current.running === true || current.pendingInteraction)) return
          const listSnap = listSnapshot()
          if (!listSnap || !Array.isArray(listSnap.ids) || listSnap.ids.indexOf(sessionId) === -1) return
          const freshRow = (listSnap.byId && listSnap.byId[sessionId]) || row
          if (freshRow && freshRow.origin === 'subagent') return
          let busy = false
          let sawConfirm = false
          for (let i = 0; i < list.length; i++) {
            const adapter = list[i]
            if (adapters.get(adapter.id) !== adapter) continue
            const key = keyOf(adapter.id, sessionId)
            if (startEpochs[i] !== epochOf(key)) {
              // A newer observation already landed for this adapter+session
              // while the gate request was in flight (for example a poll saw
              // idle after this gate read busy). Trust that newer state instead
              // of rolling it back with the stale answer; the newer state was
              // already announced/queued by whoever applied it.
              const known = adapterSignals.get(key)
              if (known === 'needs-user') sawConfirm = true
              else if (known === 'busy') busy = true
              continue
            }
            const result = results[i]
            if (!result || result.status !== 'ok') continue
            const signal = result.signal
            if (!signal || signal.state === 'unknown') continue
            if (signal.state === 'needs-user') {
              sawConfirm = true
              handleAdapterSignal(adapter, sessionId, freshRow, signal)
            } else if (signal.state === 'busy') {
              busy = true
              handleAdapterSignal(adapter, sessionId, freshRow, signal)
            } else if (signal.state === 'idle') {
              handleAdapterSignal(adapter, sessionId, freshRow, signal)
            }
          }
          if (!sawConfirm && busy) {
            if (!hasCompletionCard(sessionId, failed, turn)) busyDone.set(sessionId, { failed: !!failed, turn: turn })
          }
          if (!sawConfirm && !busy) announceCompletion(sessionId, freshRow, failed, turn)
          refreshPolling()
        }).catch(function () {})
      }

      // Startup/reconnect baseline probe: a plan staged while DSH was away never
      // crosses a turn boundary, so without this one-shot read its confirmation
      // would never appear. Guarded by the gate epoch so a quick disconnect
      // invalidates the response.
      function probeAtBaseline(sessionId, probeEpoch) {
        if (stopped || !fetchAvailable()) return
        const list = Array.from(adapters.values())
        if (!list.length) return
        const startEpochs = list.map(function (adapter) { return epochOf(keyOf(adapter.id, sessionId)) })
        Promise.all(list.map(function (adapter) {
          return readAdapterSignal(adapter, sessionId, { conditional: false })
        })).then(function (results) {
          if (stopped || gateEpoch !== probeEpoch) return
          let current = null
          try { current = status.getSnapshot().get(sessionId) } catch (e) {}
          if (current && (current.running === true || current.pendingInteraction)) return
          const row = (listSnapshot().byId || {})[sessionId] || null
          if (row && row.origin === 'subagent') return
          let changed = false
          for (let i = 0; i < list.length; i++) {
            const adapter = list[i]
            if (adapters.get(adapter.id) !== adapter) continue
            const key = keyOf(adapter.id, sessionId)
            // A newer observation already decided this adapter+session while
            // the baseline read was in flight; a stale baseline answer must not
            // roll that state back (same rule as the gate below).
            if (startEpochs[i] !== epochOf(key)) continue
            const result = results[i]
            if (!result || result.status !== 'ok') continue
            const signal = result.signal
            if (!signal || signal.state === 'unknown') continue
            if (signal.state === 'needs-user' || signal.state === 'busy') {
              handleAdapterSignal(adapter, sessionId, row, signal)
              changed = true
            } else if (signal.state === 'idle') {
              handleAdapterSignal(adapter, sessionId, row, signal)
            }
          }
          if (changed) refreshPolling()
        }).catch(function () {})
      }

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

      function listSnapshot() {
        try { return ctx.sessions.list.getSnapshot() } catch (e) { return { phase: 'loading', ids: [], byId: {} } }
      }

      function rowOf(id) {
        const l = listSnapshot()
        return (l && l.byId && l.byId[id]) || null
      }

      function coreDigestValue(pending) {
        if (!pending) return null
        return pending.key != null ? String(pending.key) : '#pending'
      }

      // Announce a core pending interaction at most once per request key. The
      // digest survives manual reads and auto-dismiss-on-return; it is cleared
      // only when the interaction disappears (a later one with the same key is
      // then treated as a new signal).
      function announceCoreOnce(id, row, pending) {
        const value = coreDigestValue(pending)
        if (value != null && coreDigested.get(id) === value) return false
        if (value != null) coreDigested.set(id, value)
        announceConfirm(id, row, pending)
        return true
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
        try { applyStateCore() } finally { if (!stopped) refreshPolling() }
      }

      function applyStateCore() {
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
        hostReady = ready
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
          // Invalidate in-flight adapter observations from the disconnected epoch.
          for (const key of Array.from(adapterEpochs.keys())) bumpEpoch(key)
          return
        }

        if (!initialized) {
          gateEpoch++
          gateSeq.clear()
          // v2: adapter digests and existing adapter cards survive a reconnect;
          // the baseline probe below reconciles them with fresh state (same
          // request is not re-announced, a new one still is).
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
              coreDigested.delete(id)
            } else if (!hasConfirmCard(id, pending.key)) {
              // P1-1: an interaction still waiting at startup/reconnect is not
              // history — announce it once. Skipped when a card carrying the
              // same request key is already on screen, or when this exact key
              // was already announced/dismissed in this renderer.
              announceCoreOnce(id, list.byId[id] || null, pending)
            } else {
              // Card already on screen: remember its key as digested.
              coreDigested.set(id, coreDigestValue(pending))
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
              coreDigested.delete(entry[0])
            }
          }
          for (const id of Array.from(prev.keys())) {
            if (!present.has(id)) {
              prev.delete(id)
              busyDone.delete(id)
            }
          }
          pruneWaitStateForList(listed)
          deferred.clear()
          initialized = true
          baselineUntil = Date.now() + STARTUP_BASELINE_MS
          // P1-1 companion (now generic): probe waiting adapters once at the
          // baseline. A plan staged while DSH was away may be visible before
          // any status entry arrives, so walk the visible session list.
          const probeEpoch = gateEpoch
          for (const id of Array.from(list.ids)) {
            const row = list.byId[id] || null
            if (!row || row.origin === 'subagent') continue
            const st = map.get(id) || {}
            if (st.running === true || st.pendingInteraction) continue
            probeAtBaseline(id, probeEpoch)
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
            busyDone.delete(id)
            // v2: only a *newly started* turn supersedes adapter confirmations.
            // Status publishes during a turn that is already running (which may
            // belong to other sessions or just refresh fields) must not clear a
            // still-waiting adapter confirmation or drop its digest.
            if (!wasRunning) resetAdapterConfirm(id)
            markRecent(id)
          }

          if (key && key !== oldKey) {
            lastPending.set(id, key)
            cancelGate(id)
            busyDone.delete(id)
            resetAdapterConfirm(id)
            // v2: a brand-new core interaction always notifies (it is a new
            // signal); then its key is recorded as digested.
            coreDigested.delete(id)
            announceCoreOnce(id, row, pending)
          } else if (!key && oldKey) {
            lastPending.set(id, null)
            clearConfirm(id)
            coreDigested.delete(id)
          }

          if (turned) {
            // `failed` is the Host's own verdict for this exact turn (turn/end
            // reason.kind === 'error'), independent of whether it is unread.
            const failed = item.failed === true || (item.failed === undefined && st.completionFailed === true)
            deferred.set(id, { turn: turn, failed: failed, needTurn: false })
            markRecent(id)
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
            coreDigested.delete(id)
          }
        }
        // v2: a session that leaves the visible session list no longer owns
        // local reminders. Drop its cards together with their collapse/removal
        // timers and system notification handles so nothing lingers.
        for (const t of Array.from(toasts)) {
          if (t.demo || !t.sessionId) continue
          if (!listed(t.sessionId)) removeToast(t.id)
        }
        // Adapter state for sessions that left the visible list is released so
        // nothing lingers and a later fresh turn can notify again.
        pruneWaitStateForList(listed)
        for (const id of Array.from(deferred.keys())) {
          if (!listed(id) || (!map.has(id) && !hasItem(id))) deferred.delete(id)
        }
        for (const id of Array.from(prev.keys())) {
          if (!map.has(id) && !listed(id) && !hasItem(id)) prev.delete(id)
        }
      }

      // Drop every piece of adapter routing state that belongs to a session no
      // longer present in the visible session list: last known signals, card
      // generations, confirmation digests, cached validators, discovery hints,
      // deferred completions and pollers. Removing the poller/pinger state also
      // invalidates any in-flight probe (its callback sees the poller is gone).
      function pruneWaitStateForList(listed) {
        for (const map of [adapterSignals, adapterDigested, adapterEpochs, etagCache]) {
          for (const key of Array.from(map.keys())) {
            if (!listed(sessionIdOfKey(key))) map.delete(key)
          }
        }
        for (const id of Array.from(recentSessions.keys())) {
          if (!listed(id)) recentSessions.delete(id)
        }
        for (const id of Array.from(busyDone.keys())) {
          if (!listed(id)) busyDone.delete(id)
        }
        for (const [key, p] of Array.from(pollers.entries())) {
          if (!listed(p.sessionId)) pollers.delete(key)
        }
      }

      const unsubs = []
      try { unsubs.push(status.subscribe(applyState)) } catch (e) { console.warn('[dsh-notify-cards] status subscribe failed', e) }
      try {
        if (status.readingReady && typeof status.readingReady.subscribe === 'function') {
          unsubs.push(status.readingReady.subscribe(applyState))
        }
      } catch (e) { console.warn('[dsh-notify-cards] readingReady subscribe failed', e) }
      try {
        if (status.reading && status.reading.state && typeof status.reading.state.subscribe === 'function') {
          unsubs.push(status.reading.state.subscribe(applyState))
        }
      } catch (e) { console.warn('[dsh-notify-cards] reading state subscribe failed', e) }
      try {
        if (ctx.sessions.list && typeof ctx.sessions.list.subscribe === 'function') {
          unsubs.push(ctx.sessions.list.subscribe(applyState))
        }
      } catch (e) {}

      // Window/document presence listeners: a real "left then came back"
      // (blur -> focus, or hidden -> visible) auto-dismisses local cards; any
      // pointer/key interaction in DSH outside the reminder layer also does
      // (v0.2.1), because the user may never have lost window focus.
      try { window.addEventListener('blur', onWindowBlur) } catch (e) {}
      try { window.addEventListener('focus', onWindowFocus) } catch (e) {}
      try { document.addEventListener('visibilitychange', onVisibilityChange) } catch (e) {}
      try { document.addEventListener('pointerdown', onUserActivity, true) } catch (e) {}
      try { document.addEventListener('keydown', onUserActivity, true) } catch (e) {}

      perm = currentPermission()
      applyState()
      publish()

      return function dispose() {
        stopped = true
        gateEpoch++
        gateSeq.clear()
        if (pollTimer !== null) { try { clearTimeout(pollTimer) } catch (e) {} pollTimer = null }
        pollers.clear()
        adapterSignals.clear()
        adapterDigested.clear()
        adapterEpochs.clear()
        recentSessions.clear()
        etagCache.clear()
        busyDone.clear()
        away = false
        try { window.removeEventListener('blur', onWindowBlur) } catch (e) {}
        try { window.removeEventListener('focus', onWindowFocus) } catch (e) {}
        try { document.removeEventListener('visibilitychange', onVisibilityChange) } catch (e) {}
        try { document.removeEventListener('pointerdown', onUserActivity, true) } catch (e) {}
        try { document.removeEventListener('keydown', onUserActivity, true) } catch (e) {}
        if (leaveHook === myLeaveHook) leaveHook = null
        if (adapterChangeHook === onAdaptersChanged) adapterChangeHook = null
        prefListeners.delete(onPrefsChanged)
        for (const u of unsubs) { try { if (typeof u === 'function') u() } catch (e) {} }
        clearAllToastTimers()
        for (const t of toasts) safeClose(t.notif)
        toasts = []
        publish()
      }
    }

    function apply(ctx) {
      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-notify-cards.overlay',
          order: 150,
        }, Overlay)
      })
      ctx.slots.inject('settings.general.group.notifications.item', function () {
        return ctx.slots.register({
          name: 'settings.general.group.notifications.item',
          id: 'dsh-notify-cards.settings',
          order: 10,
        }, SettingsRow)
      })
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () { return startEngine(ctx) }, 'dsh-notify-cards: reminder engine')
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
