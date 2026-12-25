'use strict'
// Native input regression: compiles a throwaway test harness against the
// fresh helper EXE. The harness creates its own 1%-opacity test windows and
// drives them with real OS mouse input, restoring the cursor after each
// click. It never starts DSH, the helper host process, or a real reminder.
//
// The probe pauses after every click until this parent has asserted that
// click's exact stdout event list (type, id, owner, session, demo, count).
// Fold/expand must emit nothing; every other click must emit exactly one
// matching primary/close. An absent or extra event fails at that click.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const helper = path.join(root, 'lib', 'desktop', 'DshNotifyHelper.exe')
const source = path.join(__dirname, 'native-click.probe.cs')

function cardEvent (event, id) {
  return { event, id, owner: 'probe-owner', sessionId: 'probe-session', demo: false }
}

const expectedCases = [
  { label: 'expanded-body-text', events: [cardEvent('primary', 'probe-body-text')] },
  { label: 'expanded-blank-space', events: [cardEvent('primary', 'probe-body-blank')] },
  { label: 'primary-button-text', events: [cardEvent('primary', 'probe-primary')] },
  { label: 'fold-button', events: [] },
  { label: 'expanded-close', events: [cardEvent('close', 'probe-close-expanded')] },
  { label: 'collapsed-bar-body-text', events: [cardEvent('primary', 'probe-collapsed-body')] },
  { label: 'expand-button', events: [] },
  { label: 'collapsed-close', events: [cardEvent('close', 'probe-close-collapsed')] }
]

function runInteractive (probe, helperExe) {
  return new Promise((resolve, reject) => {
    const child = spawn(probe, [helperExe], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let settled = false
    let timer = null
    let stdoutPending = ''
    let stderrPending = ''
    let stderrText = ''
    let caseIndex = 0
    let consumed = 0
    let pendingCase = null
    const events = []

    const transcript = () => 'events=' + JSON.stringify(events) + '\nstderr:\n' + stderrText + stderrPending
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch {}
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const acknowledge = (label) => {
      pendingCase = null
      if (settled) return
      try {
        assert.ok(caseIndex < expectedCases.length, 'unexpected extra click case: ' + label)
        const expected = expectedCases[caseIndex]
        assert.equal(label, expected.label, 'click cases arrived out of order')
        const actual = events.slice(consumed)
        consumed = events.length
        try {
          assert.deepEqual(actual, expected.events)
        } catch (err) {
          throw new Error('per-click event oracle mismatch at ' + label + ': ' + err.message)
        }
        caseIndex += 1
        child.stdin.write('NEXT\n')
      } catch (err) {
        fail(new Error(err.message + '\n' + transcript()))
      }
    }

    timer = setTimeout(() => fail(new Error('native click probe timed out')), 40000)
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')

    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutPending += chunk
      try {
        for (;;) {
          const nl = stdoutPending.indexOf('\n')
          if (nl < 0) break
          const line = stdoutPending.slice(0, nl).trim()
          stdoutPending = stdoutPending.slice(nl + 1)
          if (line) events.push(JSON.parse(line))
        }
      } catch (err) {
        fail(new Error('invalid helper event JSON: ' + err.message + '\n' + transcript()))
      }
    })

    child.stderr.on('data', (chunk) => {
      if (settled) return
      stderrPending += chunk
      for (;;) {
        const nl = stderrPending.indexOf('\n')
        if (nl < 0) break
        const line = stderrPending.slice(0, nl).replace(/\r$/, '')
        stderrPending = stderrPending.slice(nl + 1)
        stderrText += line + '\n'
        const marker = 'PROBE case-end '
        if (!line.startsWith(marker) || pendingCase !== null) continue
        const label = line.slice(marker.length).trim()
        pendingCase = label
        // Let the stdout pipe deliver the click's event before judging it.
        setTimeout(() => acknowledge(label), 20)
      }
    })

    child.on('error', (err) => fail(new Error('probe spawn failed: ' + err.message)))
    child.on('close', (code, signal) => {
      if (settled) return
      try {
        if (stdoutPending.trim()) events.push(JSON.parse(stdoutPending.trim()))
        if (stderrPending.trim()) stderrText += stderrPending + '\n'
        assert.equal(signal, null, 'probe did not exit normally')
        assert.equal(code, 0, 'native click probe exit code ' + code)
        assert.equal(caseIndex, expectedCases.length, 'probe did not complete every click case')
        assert.equal(consumed, events.length, 'helper emitted events outside a click case')
        assert.match(stderrText, /NATIVE_CLICK_PROBE failures=0/)
        assert.equal((stderrText.match(/^NATIVE_CLICK PASS /gm) || []).length, 8, 'expected 8 passing visual checks')
        assert.deepEqual(events, expectedCases.flatMap(item => item.events), 'complete per-click event transcript mismatch')
        settled = true
        clearTimeout(timer)
        resolve()
      } catch (err) {
        fail(new Error(err.message + '\n' + transcript()))
      }
    })
  })
}

test('native card: body/blank/collapsed bar jump; fold/expand/close stay isolated (real mouse input)', { timeout: 60000 }, async () => {
  const framework = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  const csc = path.join(framework, 'csc.exe')
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-click-'))
  const probe = path.join(stage, 'native-click-probe.exe')
  try {
    const compiled = spawnSync(csc, [
      '/nologo', '/target:exe', '/out:' + probe,
      '/r:' + path.join(framework, 'WPF', 'PresentationFramework.dll'),
      '/r:' + path.join(framework, 'WPF', 'PresentationCore.dll'),
      '/r:' + path.join(framework, 'WPF', 'WindowsBase.dll'),
      '/r:' + path.join(framework, 'System.Xaml.dll'),
      source
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    assert.equal(compiled.status, 0, 'probe compile failed:\n' + (compiled.stdout || '') + (compiled.stderr || ''))
    await runInteractive(probe, helper)
  } finally {
    // Windows can report the just-exited probe image as busy for a few ms.
    // Retry only the throwaway temp stage; never hide a test assertion failure.
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        fs.rmSync(stage, { recursive: true, force: true })
        break
      } catch (err) {
        if (attempt === 19) throw err
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  }
})
