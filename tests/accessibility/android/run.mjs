import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function runAndroid({ out, sha, stage, platform, source, verify }) {
  const serial = process.env.ANDROID_SERIAL
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const pkg = 'dev.domport.accessibilityprobe'
  const runner = process.env.RUNNER ?? 'local-arm64'
  const tmp = '/data/local/tmp/domport-accessibility-' + process.pid + '.xml'
  const raw = (...args) => execFileSync('adb', ['-s', serial, ...args], { timeout: 60000, maxBuffer: 32 << 20 })
  const adb = (...args) => raw(...args).toString().trim()
  const shell = (...args) => adb('shell', ...args)
  const prop = key => shell('getprop', key)
  const save = (name, value) => writeFileSync(join(out, name), value)
  const json = (name, value) => save(name, JSON.stringify(value, null, 2) + '\n')
  const phase = async expected => {
    const until = Date.now() + 30000
    while (Date.now() < until) {
      const data = adb('exec-out', 'run-as', pkg, 'cat', 'files/accessibility.json')
      if (data.startsWith('{') && data.endsWith('}')) {
        const trace = JSON.parse(data)
        json('accessibility.json', trace)
        assert.equal(trace.error, '')
        if (trace.phase === expected) return trace
      }
      await delay(140)
    }
    throw new Error('Timed out waiting for native phase ' + expected)
  }
  function capture(step) {
    shell('uiautomator', 'dump', tmp)
    const image = raw('exec-out', 'screencap', '-p')
    assert.equal(image.readUInt32BE(), 0x89504e47)
    save(step + '.png', image)
    const tree = adb('exec-out', 'cat', tmp)
    save(step + '.xml', tree)
    assert(tree.includes('package="' + pkg + '"'))
    assert(!tree.includes('WebView'))
    if (step !== 'retired') {
      for (const name of ['Reader list', 'Your name', step === 'first' ? 'Save reader' : 'Save again']) {
        assert(tree.includes(name), 'Missing native traversal item ' + name)
      }
      assert(!tree.includes('Never announce this button'))
      assert(tree.includes('class="android.widget.EditText"'))
    }
  }
  assert(isAbsolute(out))
  assert.match(serial ?? '', /^emulator-\d+$/)
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  let installed = false
  try {
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('sys.boot_completed'), '1')
    const abi = prop('ro.product.cpu.abi')
    assert(['arm64-v8a', 'x86_64'].includes(abi))
    const osBuild = prop('ro.build.fingerprint')
    const screen = shell('wm', 'size')
    const density = shell('wm', 'density')
    const profiles = JSON.parse(readFileSync('contracts/matrix/runners.json')).android.avdImages
    const pin = profiles.find(p => osBuild === p.fingerprint && screen.endsWith(p.screen) && density.endsWith(' ' + p.dpi))
    const device = { abi, osBuild, screen, density, name: pin?.model ?? prop('ro.product.model'),
      avd: prop('ro.boot.qemu.avd_name') }
    json('emulator.json', device)
    const log = openSync(join(out, 'build.log'), 'wx')
    try {
      execFileSync('platforms/android/gradlew', ['-p', 'platforms/android', '--no-daemon', '--max-workers=2',
        '-PdomportAbi=' + abi, '-PdomportBuildSha=' + sha, '-PdomportAccessibilityProbe', ':playground:assembleDebug'],
      { stdio: ['ignore', log, log], timeout: 900000 })
    } finally { closeSync(log) }
    const embedded = execFileSync('unzip', ['-p', apk, 'assets/fixture.js'])
    assert(readFileSync(source).equals(embedded))
    assert(!shell('pm', 'list', 'packages', pkg).split(/\r?\n/).includes('package:' + pkg),
      'Refusing to overwrite an existing probe')
    assert.match(adb('install', '-t', apk), /Success/)
    installed = true
    save('launch.log', shell('am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity', '--ez', 'accessibilityTest', 'true'))
    const advance = state => shell('input', 'tap', String(state.buttonX), String(state.buttonY))
    const first = await phase('Ready')
    capture('first')
    advance(first)
    const flat = await phase('Flattened')
    capture('flat')
    advance(flat)
    const final = await phase('Finished')
    capture('final')
    advance(final)
    const result = await phase('Retired')
    capture('retired')
    json('observations.json', { sha, stage, platform, runner, device,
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
    if (installed) {
      shell('rm', '-f', tmp)
      assert.match(adb('uninstall', pkg), /Success/)
    }
  }
}
