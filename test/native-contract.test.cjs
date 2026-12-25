'use strict'
// Native contract regression: a throwaway WPF probe loads the freshly built
// helper EXE and verifies the pure layout at three real work-area sizes plus
// dispatcher-timer/handler/visual cleanup on every close path. It never shows
// a window, starts DSH, creates a real reminder, or sends mouse/keyboard input.
// It also covers the pure foreground-candidate policy. Its R2 checks call
// Controller.Primary directly by reflection (not the real OnCardClicked click
// entry, which sets Leaving=true and stops the timer first) and observe the
// target at the test-only focus hook while still registered in cards/order,
// cleaned=false, with window content present. Leaving=false and timer enabled
// there are direct-call observations, not claims about real click behavior.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const helper = path.join(root, 'lib', 'desktop', 'DshNotifyHelper.exe')
const source = path.join(__dirname, 'native-contract.probe.cs')

test('native focus source enumerates top-level windows instead of trusting MainWindowHandle', () => {
  const source = fs.readFileSync(path.join(root, 'helper', 'DshNotifyHelper.cs'), 'utf8')
  // The old implementation focused Process.MainWindowHandle, which in the
  // incident was a transient titleless window. Keep the OS-level enumeration
  // contract explicit so a later refactor cannot silently reintroduce it.
  assert.doesNotMatch(source, /\.\s*MainWindowHandle\b/)
  for (const api of ['EnumWindows', 'GetWindowThreadProcessId', 'IsWindowVisible', 'GetWindow(', 'GetWindowLong', 'GetWindowTextLength', 'GetWindowText(', 'GetClassName', 'GetForegroundWindow', 'AttachThreadInput', 'BringWindowToTop']) {
    assert.ok(source.includes(api), 'helper must use ' + api)
  }
})

test('native contract: stack stays in 1080p/768p work areas and every close path releases resources', { timeout: 45000 }, () => {
  const framework = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  const csc = path.join(framework, 'csc.exe')
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-contract-'))
  const probe = path.join(stage, 'native-contract-probe.exe')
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

    const run = spawnSync(probe, [helper], { encoding: 'utf8', windowsHide: true, timeout: 35000 })
    assert.equal(run.status, 0, 'native contract probe failed:\n' + (run.stderr || '') + '\n' + (run.stdout || ''))
    assert.match(run.stderr, /NATIVE_CONTRACT failures=0/)
    // R2 observations come from direct reflection calls to Primary, not OnCardClicked.
    assert.equal((run.stderr.match(/^NATIVE_CONTRACT PASS /gm) || []).length, 176, run.stderr)
    const events = run.stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    assert.deepEqual(events.map(e => [e.event, e.id, e.owner, e.sessionId, e.demo]), [
      ['primary', 'res-primary', 'probe-click', 'probe-session', false],
      ['close', 'res-other-owner', 'probe-other', 'probe-session', false],
      ['primary', 'res-demo-focus', 'probe-demo', 'probe-session', true],
      ['primary', 'res-single-focus', 'probe-single', 'probe-session', false],
      ['close', 'res-user-close', 'probe-close', 'probe-session', false]
    ])
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})
