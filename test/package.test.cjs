'use strict'

// Packaging regression: the helper's obj directory is local build staging and
// can hold a locked previous EXE. It must never leak into the npm tarball.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const EXPECTED_PUBLISHED_FILES = [
  'LICENSE', 'README.md',
  'assets/deepseek-harness.svg', 'assets/dsh-brand-wordmark.png', 'assets/dsh-brand-wordmark.svg',
  'cordis.patch.yml', 'docs/preview-cards.png',
  'helper/DshNotifyHelper.cs', 'helper/app.manifest', 'helper/build.ps1', 'icon.svg',
  'lib/client.js', 'lib/desktop/DshNotifyHelper.exe', 'lib/index.js', 'locale/en.json', 'locale/zh.json',
  'package.json',
]

test('npm pack includes one fresh helper EXE and its build inputs, never helper/obj or test probes', { timeout: 30000 }, () => {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts']
  const run = fs.existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...args], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 25000,
    })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    windowsHide: true,
    timeout: 25000,
  })
  assert.equal(run.status, 0, 'npm pack --dry-run failed:\n' + (run.stdout || '') + '\n' + (run.stderr || ''))
  let report
  try { report = JSON.parse(String(run.stdout).trim()) } catch (err) {
    throw new Error('npm pack --json output was not JSON: ' + err.message + '\n' + run.stdout)
  }
  assert.ok(Array.isArray(report) && report.length === 1 && Array.isArray(report[0].files), 'npm pack returned one package file list')
  const files = report[0].files.map((entry) => entry.path.replace(/\\/g, '/'))
  assert.deepEqual(files.filter((file) => file.startsWith('helper/obj/') || file.includes('/obj/')), [], 'build staging is not packaged')
  assert.deepEqual(files.filter((file) => /\.exe$/i.test(file)), ['lib/desktop/DshNotifyHelper.exe'], 'only the published helper binary is packaged')
  for (const required of [
    'package.json', 'README.md', 'lib/index.js', 'lib/client.js', 'lib/desktop/DshNotifyHelper.exe',
    'helper/DshNotifyHelper.cs', 'helper/app.manifest', 'helper/build.ps1',
    'assets/deepseek-harness.svg', 'docs/preview-cards.png',
  ]) assert.ok(files.includes(required), 'package keeps required file ' + required)
  assert.equal(files.some((file) => file.startsWith('test/')), false, 'test probes are not shipped')
  assert.equal(files.some((file) => file.includes('.previous.')), false, 'locked previous helper images are not shipped')
  assert.deepEqual([...files].sort(), [...EXPECTED_PUBLISHED_FILES].sort(), 'publish whitelist is exact; no logs, tmp files, probes or build staging')
})

test('t14-D real npm pack: clean extraction contains the same fresh helper bytes and loads the published bridge', { timeout: 40000 }, () => {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  assert.equal(fs.existsSync(npmCli), true, 'bundled npm CLI is available')
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-pack-'))
  try {
    const run = spawnSync(process.execPath, [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', stage], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 25000,
    })
    assert.equal(run.status, 0, 'npm pack failed:\n' + (run.stdout || '') + '\n' + (run.stderr || ''))
    const report = JSON.parse(String(run.stdout).trim())
    assert.equal(report.length, 1)
    const tgz = path.join(stage, report[0].filename)
    assert.equal(fs.existsSync(tgz), true, 'tarball exists: ' + tgz)
    const unpack = path.join(stage, 'unpack')
    fs.mkdirSync(unpack)
    const tar = spawnSync('tar', ['-xzf', tgz, '-C', unpack], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    assert.equal(tar.status, 0, 'tar extraction failed:\n' + (tar.stderr || '') + (tar.stdout || ''))
    const pkg = path.join(unpack, 'package')
    assert.equal(fs.existsSync(pkg), true)
    const listed = []
    function walk(dir, prefix) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? prefix + '/' + ent.name : ent.name
        if (ent.isDirectory()) walk(path.join(dir, ent.name), rel)
        else listed.push(rel)
      }
    }
    walk(pkg, '')
    assert.deepEqual(listed.sort(), [...EXPECTED_PUBLISHED_FILES].sort(), 'cleanly unpacked tarball has only published files')
    for (const forbidden of [/\.pdb$/i, /\.log$/i, /\.tmp$/i, /\.bak$/i, /(^|\/)obj(\/|$)/, /(^|\/)test(\/|$)/]) {
      assert.equal(listed.some((f) => forbidden.test(f)), false, 'forbidden unpacked artifact ' + forbidden)
    }
    const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    const shipped = path.join(root, 'lib', 'desktop', 'DshNotifyHelper.exe')
    const packed = path.join(pkg, 'lib', 'desktop', 'DshNotifyHelper.exe')
    assert.equal(sha(packed), sha(shipped), 'tarball EXE is byte-identical to the freshly built published EXE')
    assert.equal(fs.statSync(packed).size, fs.statSync(shipped).size)
    // Execute only the published bridge module from the clean directory. The
    // imported module itself is not a helper process and creates no windows.
    const load = spawnSync(process.execPath, ['--input-type=module', '--eval',
      "import { normalizeCard } from './lib/index.js'; const c=normalizeCard({id:'pack-check',type:'done',sessionId:'S',title:'ok'}); if(!c||c.type!=='done') process.exit(3); console.log('PACKED_BRIDGE_OK')"
    ], { cwd: pkg, encoding: 'utf8', windowsHide: true, timeout: 10000 })
    assert.equal(load.status, 0, 'packed bridge failed to load:\n' + (load.stderr || '') + (load.stdout || ''))
    assert.match(load.stdout, /PACKED_BRIDGE_OK/)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
})
