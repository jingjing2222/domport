// The HTTPS server stays in the parent process while xcodebuild or adb owns
// the child. Blocking the server event loop would invalidate cancellation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { foreground, wakeEmulator } from '../../../examples/android/window.mjs'
import { withSimulator, xc, json } from '../../../platforms/ios/RuntimeTests/simulator.mjs'
import { digest } from '../../harness/evidence.mjs'

const { values: options } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const { out, sha, platform, stage } = options
const file = name => join(out, name)
const assets = process.env.DOMPORT_NAVIGATION_ASSETS
const input = readFileSync(join(assets, 'navigation.json'))

function ios() {
  process.env.DOMPORT_REMOTE_TEST_CA = '1'
  withSimulator('URL', ({ project, test, sim }) => {
    const folder = join(project, 'platforms/ios/RuntimeTests/App')
    const app = readFileSync('tests/url/hosts/ios/URLSession.swift', 'utf8')
    writeFileSync(join(folder, 'RuntimePlayground.swift'), app.replace('__INPUT__', input.toString('base64')))
    copyFileSync('tests/url/hosts/ios/URLTests.swift', join(folder, 'RuntimeUITests.swift'))
    const pkg = 'dev.domport.playground'
    let summary
    try {
      summary = test('navigation', ['testNavigation'], 'URLTests/testNavigation')
    } finally {
      try {
        const path = sim('get_app_container', pkg, 'data')
        copyFileSync(join(path, 'Documents/navigation.json'), file('trace.json'))
      } catch (error) {
        if (summary) throw error
      }
    }
    const binary = join(sim('get_app_container', pkg, 'app'), 'DomportPlayground.debug.dylib')
    const symbols = xc('nm', '-gj', binary).split('\n').filter(s => s.startsWith('_dp_'))
    for (const op of ['load_url', 'remote_step', 'back', 'forward', 'retry', 'cancel', 'release_buffer']) {
      assert(symbols.includes('_dp_' + op), 'Missing exported API ' + op)
    }
    writeFileSync(file('symbols.txt'), symbols.join('\n') + '\n')
    return { device: summary.device.modelName, osBuild: summary.device.osBuildNumber,
      abi: summary.device.architecture, runtime: digest(readFileSync(binary)), trace: 'trace.json' }
  })
}

async function android() {
  mkdirSync(out)
  const serial = process.env.ANDROID_SERIAL
  assert.match(serial ?? '', /^emulator-\d+$/)
  const pkg = 'dev.domport.urlprobe'
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const temp = '/data/local/tmp/domport-url-' + process.pid + '.xml'
  const run = (tool, args) => execFileSync(tool, args, { timeout: 60000, maxBuffer: 32 << 20 })
  const adb = (...args) => run('adb', ['-s', serial, ...args])
  const net = (...args) => adb(...args).toString().trim()
  const shell = (...args) => net('shell', ...args)
  const prop = key => shell('getprop', key)
  assert.equal(prop('ro.kernel.qemu'), '1')
  assert.equal(prop('sys.boot_completed'), '1')
  const abi = prop('ro.product.cpu.abi')
  const osBuild = prop('ro.build.fingerprint')
  const pins = JSON.parse(readFileSync('contracts/matrix/runners.json')).android.avdImages
  const machine = pins.find(pin => pin.fingerprint === osBuild && shell('wm', 'size').endsWith(pin.screen) &&
    shell('wm', 'density').endsWith(' ' + pin.dpi))
  assert(machine && ['arm64-v8a', 'x86_64'].includes(abi))
  const save = (name, data) => writeFileSync(file(name), data)
  const build = execFileSync('./gradlew', ['--max-workers', '2', '-PdomportAbi=' + abi,
    '-PdomportBuildSha=' + sha, '-PdomportRemoteTestCA', '-PdomportURLProbe=' + assets,
    ':playground:assembleDebug'], { cwd: 'platforms/android', timeout: 900000, maxBuffer: 16 << 20 })
  save('gradle.log', build)
  const lib = run('unzip', ['-p', apk, 'lib/' + abi + '/libdomport_android.so'])
  assert.equal(lib.readUInt32BE(), 0x7f454c46)
  assert(input.equals(run('unzip', ['-p', apk, 'assets/navigation.json'])))
  assert(!shell('pm', 'list', 'packages', pkg).split(/\r?\n/).includes('package:' + pkg),
    'Use a clean emulator. Refusing to replace an existing application.')
  const port = 'tcp:' + new URL(JSON.parse(input).baseUrl).port
  let installed = false
  net('reverse', '--no-rebind', port, port)
  try {
    wakeEmulator(net)
    assert.match(net('install', '-t', apk), /Success/)
    installed = true
    const start = shell('am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity')
    save('launch.log', start)
    assert.match(start, /Status: ok/)
    async function wait(phase) {
      const limit = performance.now() + 18000
      while (performance.now() < limit) {
        const data = net('exec-out', 'run-as', pkg, 'cat', 'files/navigation.json')
        if (data.startsWith('[')) {
          const rows = JSON.parse(data)
          json(file('trace.json'), rows)
          assert(!rows.some(row => row.type === 'error'), 'Native failure ' + data.slice(-480))
          const row = rows.find(row => phase === 'closed' ? row.type === 'closed' :
            row.type === 'ready' && row.phase === phase)
          if (row) return row
        }
        await delay(120)
      }
      throw new Error('Timed out waiting for ' + phase)
    }
    const schedule = ['trusted', 'shown1', 'shown2', 'shown3', 'shown4', 'shown5', 'fragment',
      'shown6', 'cancelled', 'empty', 'download', 'shown7', 'failed', 'shown8', 'shown9']
    for (const phase of schedule) {
      const row = await wait(phase)
      if (['shown1', 'shown2', 'shown6', 'download', 'shown7', 'shown8', 'shown9'].includes(phase)) {
        const xml = await foreground(net, pkg, temp, save, phase)
        assert(!xml.includes('WebView'))
        const png = adb('exec-out', 'screencap', '-p')
        assert.equal(png.readUInt32BE(), 0x89504e47)
        save(phase + '.png', png)
      }
      const label = ({ shown1: 'Next page', shown5: 'Jump', fragment: 'Submit' })[phase] ?? phase
      const target = row.views.find(item => item.text === label)
      assert(target && target.h > 0 && target.w > 0, 'No visible native target ' + label)
      shell('input', 'tap', String(Math.round(target.x + target.w * 0.4)), String(Math.round(target.y + target.h / 2)))
    }
    await wait('closed')
    json(file('observations.json'), { sha, stage, platform, runner: process.env.RUNNER ?? 'local-arm64',
      device: machine.model, osBuild, abi, apk: digest(readFileSync(apk)), runtime: digest(lib), trace: 'trace.json' })
  } catch (error) {
    if (installed) {
      const processes = shell('pidof ' + pkg + ' || true')
      if (/^\d+$/.test(processes)) save('app.log', shell('logcat', '-d', '--pid=' + processes, '-t', '180'))
      save('failure.png', adb('exec-out', 'screencap', '-p'))
    }
    throw error
  } finally {
    try {
      shell('rm', '-f', temp)
      if (installed) assert.match(net('uninstall', pkg), /Success/)
    } finally { net('reverse', '--remove', port) }
  }
}
if (platform === 'ios') ios()
else { assert.equal(platform, 'android'); await android() }
