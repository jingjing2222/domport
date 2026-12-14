import { verifyScrollStops } from './stops.mjs'
import { overflowPixels, stickyPixels } from '../pixel.mjs'
import { androidImage } from '../../harness/evidence.mjs'
import assert from 'node:assert/strict'
import { gestureTiming, verifyInjection } from './gesture.mjs'
import { verifySender } from './sender.mjs'
import { terminalContacts, verifyTerminal } from './terminal.mjs'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function runAndroid({ out, sha, stage, platform, source, verify }) {
  const serial = process.env.ANDROID_SERIAL
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const pkg = 'dev.domport.scrollprobe'
  const driver = 'dev.domport.swipedriver'
  const runner = process.env.RUNNER ?? 'local-arm64'
  const tmp = '/data/local/tmp/domport-scroll-' + process.pid + '.xml'
  const raw = (...args) => execFileSync('adb', ['-s', serial, ...args], { timeout: 60000, maxBuffer: 32 << 20 })
  const adb = (...args) => raw(...args).toString().trim()
  const shell = (...args) => adb('shell', ...args)
  const prop = key => shell('getprop', key)
  const save = (name, value) => writeFileSync(join(out, name), value)
  const json = (name, value) => save(name, JSON.stringify(value, null, 2) + '\n')
  const phase = async (expected, file = 'scroll.json') => {
    const until = Date.now() + 30000
    while (Date.now() < until) {
      const data = adb('exec-out', 'run-as', pkg, 'cat', 'files/' + file)
      if (data.startsWith('{') && data.endsWith('}')) {
        const trace = JSON.parse(data)
        json(file, trace)
        assert.equal(trace.error, '')
        if (trace.phase === expected) return trace
      }
      await delay(140)
    }
    throw new Error('Timed out waiting for native phase ' + expected)
  }
  function capture(step, trace) {
    shell('uiautomator', 'dump', tmp)
    const image = raw('exec-out', 'screencap', '-p')
    assert.equal(image.readUInt32BE(), 0x89504e47)
    save(step + '.png', image)
    const tree = adb('exec-out', 'cat', tmp)
    save(step + '.xml', tree)
    assert(tree.includes('package="' + pkg + '"'))
    assert(!tree.includes('WebView'))
    if (step === 'first') verifyScrollStops(tree, pkg, trace)
  }
  assert(isAbsolute(out))
  assert.match(serial ?? '', /^emulator-\d+$/)
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  let installed = false, driving = false
  try {
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('sys.boot_completed'), '1')
    const abi = prop('ro.product.cpu.abi')
    assert(['arm64-v8a', 'x86_64'].includes(abi))
    const osBuild = prop('ro.build.fingerprint')
    const screen = shell('wm', 'size')
    const density = shell('wm', 'density')
    const pin = androidImage({ stage, abi, osBuild, screen, density })
    const device = { abi, osBuild, screen, density, name: pin.model,
      avd: prop('ro.boot.qemu.avd_name') }
    json('emulator.json', device)
    save('gesture-tests.log', execFileSync(process.execPath, ['--test', '--test-reporter=tap',
      'tests/scroll/android/gesture.test.mjs', 'tests/scroll/android/sender.test.mjs',
      'tests/scroll/android/terminal.test.mjs']))
    const log = openSync(join(out, 'build.log'), 'wx')
    try {
      execFileSync('platforms/android/gradlew', ['-p', 'platforms/android', '--no-daemon', '--max-workers=2',
        '-PdomportAbi=' + abi, '-PdomportBuildSha=' + sha, '-PdomportScrollProbe', ':playground:assembleDebug'],
      { stdio: ['ignore', log, log], timeout: 900000 })
    } finally { closeSync(log) }
    const embedded = execFileSync('unzip', ['-p', apk, 'assets/fixture.js'])
    assert(readFileSync(source).equals(embedded))
    for (const name of [pkg, driver]) {
      assert(!shell('pm', 'list', 'packages', name).split(/\r?\n/).includes('package:' + name),
        'Refusing to overwrite an existing probe')
    }
    const dir = mkdtempSync(join(tmpdir(), 'domport-swipe-'))
    try {
      const sender = join(dir, 'sender.apk')
      execFileSync('bash', ['tests/scroll/driver/build.sh', sender], { timeout: 120000 })
      assert.match(adb('install', '-t', sender), /Success/)
      driving = true
    } finally { rmSync(dir, { recursive: true, force: true }) }
    assert.match(adb('install', '-t', apk), /Success/)
    installed = true
    // Exercise terminal movement independently of the continuous drag and
    // momentum checks. The second launch gets a fresh runtime and trace.
    const component = pkg + '/dev.domport.example.MainActivity'
    const session = randomBytes(16).toString('hex')
    save('terminal-launch.log', shell('am', 'start', '-W', '--es', 'terminalPan', session, '-n', component))
    const ready = await phase('Ready', 'terminal.json')
    json('terminal-ready.json', ready)
    assert.equal(ready.session, session)
    assert.equal(ready.sha, sha)
    assert.equal(ready.digest, createHash('sha256').update(embedded).digest('hex'))
    for (const [from, to] of terminalContacts(ready)) {
      if (from[0] === to[0] && from[1] === to[1]) shell('input', 'tap', ...from.map(String))
      else shell('input', 'touchscreen', 'swipe', ...from.map(String), ...to.map(String), '0')
    }
    verifyTerminal(await phase('Terminal', 'terminal.json'), ready)
    shell('am', 'force-stop', pkg)
    save('launch.log', shell('am', 'start', '-W', '-n', component))
    const first = await phase('Ready')
    assert.deepEqual(first.nativeViewports, [2, 5, 75, 80])
    capture('first', first)
    const x = css => String(Math.round(first.originX + css * first.density))
    const y = css => String(Math.round(first.originY + css * first.density))
    const swipe = (from, to, duration) =>
      shell('input', 'touchscreen', 'swipe', x(145), y(from), x(145), y(to), String(duration))
    shell('input', 'tap', x(195), y(470))
    shell('input', 'tap', x(205), y(470))
    shell('input', 'touchscreen', 'swipe', x(80), y(470), x(25), y(390), '160')
    await phase('Panel')
    swipe(341, 271, 130)
    shell('input', 'touchscreen', 'swipe', x(235), y(470), x(291), y(470), '95')
    swipe(103, 54, 170)
    shell('input', 'touchscreen', 'swipe', x(195), y(214), x(140), y(135), '130')
    await phase('Nested')
    shell('input', 'tap', x(85), y(170))
    shell('input', 'tap', x(85), y(170))
    shell('input', 'tap', x(120), y(264))
    await phase('Script')
    capture('nested')
    const requestedMs = 105
    // The shell swipe waits for app dispatch between samples, so UI load
    // can turn its last move into a pause. Use a separate timed sender.
    const from = y(396), to = y(245)
    const report = shell('am', 'instrument', '-w', '-r', '-e', 'x', x(145),
      '-e', 'from', from, '-e', 'to', to, '-e', 'duration', String(requestedMs), driver + '/.Swipe')
    save('sender.log', report)
    assert.match(report, /INSTRUMENTATION_CODE: -1/)
    const sent = JSON.parse(report.match(/^INSTRUMENTATION_RESULT: samples=(\[.*\])$/m)?.[1])
    json('injection.json', sent)
    const phases = JSON.parse(report.match(/^INSTRUMENTATION_RESULT: phases=(\[.*\])$/m)?.[1])
    json('sender-phases.json', phases)
    const result = await phase('Finished')
    assert.deepEqual(result.nativeViewports, [2, 5, 75, 80])
    const injection = verifyInjection(sent, result.motion, { from: Number(from), to: Number(to), requestedMs })
    const sender = verifySender(sent, phases, requestedMs)
    const timing = { requestedMs, ...injection, ...sender, ...gestureTiming(result.motion, result.density) }
    // Retain timing even when the subsequent inertia assertion fails.
    json('gesture.json', timing)
    capture('final')
    const colors = stickyPixels(join(out, 'first.png'), join(out, 'final.png'),
      first.originX + 120 * first.density, first.originY + 20 * first.density)
    const overflow = overflowPixels(join(out, 'first.png'), first.originX, first.originY, first.density)
    json('observations.json', { sha, stage, platform, runner, device, stickyPixels: colors, overflow, timing,
      apkSha256: createHash('sha256').update(readFileSync(apk)).digest('hex'), ...verify(result) })
    json('result.json', { sha, status: 'PASS', evidence: 'observations.json' })
  } catch (error) {
    if (installed) {
      try { save('failure.png', raw('exec-out', 'screencap', '-p')) } catch {}
      try {
        const pid = shell('pidof', pkg)
        if (/^\d+$/.test(pid)) save('failure-process.log', adb('logcat', '-d', '--pid=' + pid, '-t', '250'))
      } catch {}
    }
    save('failure.log', String(error.stack ?? error))
    json('result.json', { sha, status: 'FAIL', evidence: 'failure.log' })
    throw error
  } finally {
    try {
      if (installed) {
        shell('rm', '-f', tmp)
        assert.match(adb('uninstall', pkg), /Success/)
      }
    } finally {
      if (driving) assert.match(adb('uninstall', driver), /Success/)
    }
  }
}
