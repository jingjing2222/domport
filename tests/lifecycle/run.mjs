import assert from 'node:assert/strict'
import { lifecyclePhases, verifyAndroidProgress, verifyIOSTaps, verifyLifecycle } from './verify.mjs'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { androidImage, digest } from '../harness/evidence.mjs'
import { withSimulator, xc } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const { out, sha, platform, stage } = values
const exec = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { timeout: 60_000, maxBuffer: 32 << 20, ...opts })
assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
assert(['ios', 'android'].includes(platform))
assert.equal(exec('git', ['rev-parse', 'HEAD']).toString().trim(), sha)
assert.equal(exec('git', ['status', '--porcelain', '--untracked-files=no']).length, 0)
assert(isAbsolute(out) && !existsSync(out))
execFileSync(process.execPath, ['--test', 'tests/lifecycle/verify.test.mjs'], { stdio: 'inherit' })
const work = mkdtempSync(join(tmpdir(), 'domport-lifecycle-'))
const events = join(work, 'http.jsonl')
const assets = join(work, 'assets')
const phases = lifecyclePhases(platform)
const save = (name, value) => writeFileSync(join(out, name), value)
const json = (name, value) => save(name, JSON.stringify(value, null, 2) + '\n')

function verify(frames) {
  const log = readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  json('http.json', log)
  return verifyLifecycle(platform, frames, log)
}

function ios(config) {
  process.env.DOMPORT_REMOTE_TEST_CA = '1'
  withSimulator('S05', ({ project, sim, test }) => {
    const { names, device } = test('sdk', [
      'fontNegotiationRejectsStaleOrMalformedFaces',
      'typographyRequiresItsOwnVersionAndValidStyleBytes',
      'typographyUpdatesTheSameNativeViews'
    ])
    const app = join(project, 'platforms/ios/RuntimeTests/App')
    copyFileSync('tests/lifecycle/ios/Controller.swift', join(app, 'RuntimePlayground.swift'))
    copyFileSync('tests/lifecycle/ios/UITests.swift', join(app, 'RuntimeUITests.swift'))
    writeFileSync(join(app, 'variant.js'), JSON.stringify(config))
    const testName = 'testProgressivePresentation'
    // Collect even partial receipts before the simulator is deleted. Preserve
    // the XCTest error if the test failed before the app could be installed.
    try {
      test('lifecycle', [testName], 'LifecycleUITests/' + testName)
    } finally {
      try {
        const data = sim('get_app_container', 'dev.domport.playground', 'data')
        for (const [name, target] of [['observations.json', 'frames.json'], ['input.json', 'input.json']]) {
          const file = join(data, 'Documents', name)
          if (existsSync(file)) copyFileSync(file, join(out, target))
        }
      } catch (error) { save('collection-error.log', String(error)) }
    }
    const frames = JSON.parse(readFileSync(join(out, 'frames.json')))
    const input = JSON.parse(readFileSync(join(out, 'input.json')))
    verifyIOSTaps(frames, input)
    const bundle = sim('get_app_container', 'dev.domport.playground', 'app')
    const binary = join(bundle, 'DomportPlayground.debug.dylib')
    const symbols = xc('nm', '-gj', binary).split('\n')
    for (const symbol of ['dp_flush_with_language', 'dp_set_text_backend_v2', 'dp_image_bytes', 'dp_click']) {
      assert(symbols.includes('_' + symbol), 'Missing ' + symbol)
    }
    return { ...verify(frames), input, device, sdk: names, uiTest: testName, binary: digest(readFileSync(binary)) }
  })
}

async function android(config) {
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  const serial = process.env.ANDROID_SERIAL
  assert.match(serial ?? '', /^emulator-\d+$/)
  const adb = (...args) => exec('adb', ['-s', serial, ...args])
  const text = (...args) => adb(...args).toString().trim()
  const shell = (...args) => text('shell', ...args)
  const prop = key => shell('getprop', key)
  const pkg = 'dev.domport.lifecycleprobe'
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const port = 'tcp:' + new URL(config.url).port
  let installed = false, forwarded = false
  try {
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('sys.boot_completed'), '1')
    const abi = prop('ro.product.cpu.abi')
    const fingerprint = prop('ro.build.fingerprint')
    androidImage({ stage, abi, osBuild: fingerprint, screen: shell('wm', 'size'), density: shell('wm', 'density') })
    mkdirSync(assets)
    writeFileSync(join(assets, 'lifecycle.json'), JSON.stringify(config))
    const args = ['--max-workers=2', '-PdomportAbi=' + abi, '-PdomportBuildSha=' + sha,
      '-PdomportLifecycleProbe=' + assets, '-PdomportRemoteTestCA', ':domport-android:testDebugUnitTest',
      ':playground:assembleDebug']
    save('gradle.log', exec('./gradlew', args, { cwd: 'platforms/android', timeout: 900_000 }))
    const xml = readFileSync('platforms/android/host/build/test-results/testDebugUnitTest/TEST-dev.domport.LayoutTest.xml', 'utf8')
    assert(xml.includes('name="fontNegotiationRejectsStaleOrMalformedFaces"'))
    assert(!/<(skipped|failure|error)[ >]/.test(xml))
    save('tests.xml', xml)
    assert.equal(exec('unzip', ['-p', apk, 'assets/lifecycle.json']).toString(), JSON.stringify(config))
    text('reverse', '--no-rebind', port, port)
    forwarded = true
    assert.match(text('install', '-t', apk), /Success/)
    installed = true
    save('launch.log', shell('am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity'))
    let previous
    function snapshot(index) {
      const raw = text('exec-out', 'run-as', pkg, 'cat', 'files/lifecycle.json')
      if (!raw.startsWith('{')) return false
      const result = JSON.parse(raw)
      json('frames.json', result)
      assert.equal(result.sha, sha)
      const ready = verifyAndroidProgress(previous, result, index)
      previous = result
      return ready
    }
    async function waitFor(index) {
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        if (snapshot(index)) return previous.frames
        await delay(180)
      }
      throw Error('No focused native snapshot for ' + phases[index] + ' ' + JSON.stringify(previous))
    }
    let frames
    for (const i of phases.keys()) {
      frames = await waitFor(i)
      await delay(150)
      const png = adb('exec-out', 'screencap', '-p')
      assert.equal(png.readUInt32BE(), 0x89504e47)
      save('frame-' + i + '.png', png)
      assert(snapshot(i), 'Lifecycle Activity lost focus during capture')
      json('frame-' + i + '.json', previous)
      if (i + 1 !== phases.length) {
        const { tapX, tapY } = frames[i]
        shell('input', 'tap', String(tapX), String(tapY))
      }
    }
    json('observations.json', { ...verify(frames), session: previous.session, sha, platform, stage, serial, fingerprint, abi,
      apk: digest(readFileSync(apk)) })
    json('result.json', { sha, status: 'PASS', evidence: 'observations.json' })
  } finally {
    if (installed) {
      shell('am', 'force-stop', pkg)
      assert.match(text('uninstall', pkg), /Success/)
    }
    if (forwarded) text('reverse', '--remove', port)
  }
}

const fixture = fork('tests/lifecycle/fixture.mjs', [events])
try {
  const [config] = await Promise.race([
    once(fixture, 'message'),
    once(fixture, 'exit').then(() => { throw Error('Lifecycle origin exited') })
  ])
  if (platform === 'ios') ios(config)
  else await android(config)
} catch (error) {
  mkdirSync(out, { recursive: true })
  if (existsSync(events)) copyFileSync(events, join(out, 'http-failure.jsonl'))
  save('lifecycle-error.log', String(error.stack ?? error))
  json('result.json', { sha, status: 'FAIL', evidence: 'lifecycle-error.log' })
  throw error
} finally {
  const closed = fixture.exitCode !== null ? Promise.resolve() : once(fixture, 'exit')
  if (fixture.connected) fixture.disconnect()
  await closed
  rmSync(work, { recursive: true, force: true })
}
