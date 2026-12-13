import assert from 'node:assert/strict'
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
const work = mkdtempSync(join(tmpdir(), 'domport-lifecycle-'))
const events = join(work, 'http.jsonl')
const assets = join(work, 'assets')
const phases = ['Before EOF', 'Interactive', 'Ready', 'Styled first', 'Restored']
if (platform === 'android') phases.push('Returned')
const save = (name, value) => writeFileSync(join(out, name), value)
const json = (name, value) => save(name, JSON.stringify(value, null, 2) + '\n')

function verify(frames) {
  assert.deepEqual(frames.map(f => f.phase), phases)
  const [first, second, ready, css, restored] = frames
  for (const [i, frame] of frames.entries()) {
    assert(frame.presentationRevision > 0 && frame.presentationRevision <= frame.revision)
    assert(BigInt(frame.presentationNs) > 0n)
    if (i === 0) continue
    const old = frames[i - 1]
    if (old.generation === frame.generation) assert.equal(frame.presentationNs, old.presentationNs)
    else assert(BigInt(frame.presentationNs) > BigInt(old.presentationNs))
  }
  assert(first.generation > 0 && first.generation === second.generation && first.generation === ready.generation)
  assert(first.revision > 0 && first.revision < second.revision && second.revision < ready.revision)
  assert(css.generation > first.generation && css.revision > 0)
  assert(restored.generation > css.generation && restored.revision > ready.revision)
  assert(restored.completeRequest > 0)
  assert.equal(restored.created, ready.created)
  assert.equal(restored.images, 2)
  // The button is inside its own overflow box on a tall document. History
  // traversal must reattach both scroll planes exactly once.
  for (const frame of frames.filter(f => ['Ready', 'Restored', 'Returned'].includes(f.phase))) {
    assert.equal(frame.viewports, 2, 'scroll depth at ' + frame.phase + ' was ' + frame.viewports)
    assert.equal(frame.sameViewports, true, 'replaced a viewport at ' + frame.phase)
  }
  assert.equal(platform === 'ios' ? restored.font : restored.advance, platform === 'ios' ? ready.font : ready.advance)
  assert.equal(first.images, 1)
  assert.equal(ready.images, 2)
  if (platform === 'ios') {
    assert.notEqual(first.font, 'DomportTestSquare')
    assert.equal(ready.font, 'DomportTestSquare')
  } else {
    assert(Math.abs(first.advance - 76) > 1 && Math.abs(first.emAdvance - 76) > 1)
    const returned = frames[5]
    assert.equal(returned.generation, restored.generation + 2)
    assert.equal(returned.queuedGeneration, returned.generation)
    assert(returned.completeRequest > restored.completeRequest)
    assert.equal(returned.created, ready.created)
    assert(returned.revision > restored.revision)
    assert.equal(returned.images, ready.images)
    for (const frame of [ready, restored, returned]) {
      assert(Math.abs(frame.emAdvance - 76) < .1)
      assert(frame.density > 0 && Math.abs(frame.advance - 76) * frame.density <= 4)
    }
  }
  assert(frames.slice(0, 3).every(f => Math.abs(f.width - 208) < 1))
  assert(Math.abs(css.width - 123) < 1 && Math.abs(css.height - 63) < 1)
  const log = readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  json('http.json', log)
  const at = name => {
    const entries = log.filter(e => e.name === name)
    assert.equal(entries.length, 1, name)
    return entries[0].ms
  }
  assert(!log.some(e => e.name.startsWith('error')))
  if (platform === 'android') assert(at('request /bounce') > at('end /held.css'))
  for (const path of ['early.png', 'hero.png', 'square.woff2', 'delayed.js']) {
    assert(at('request /' + path) < at('open tail'))
  }
  const order = ['request /article', 'end /early.png', 'request /continue', 'open tail', 'end /article',
    'request /finish', 'open async', 'end /square.woff2', 'end /hero.png', 'end /delayed.js',
    'request /blocked', 'end /blocked', 'styles blocked', 'end /held.css'].map(at)
  assert.deepEqual(order, order.slice().sort((a, b) => a - b))
  assert(at('request /parsed.png') < at('styles blocked'))
  assert(at('request /held.css') < at('styles blocked'))
  assert(at('end /held.css') - at('styles blocked') >= 1700)
  return { frames, streamHeldMs: at('end /article') - at('request /article'),
    stylesheetHeldMs: at('end /held.css') - at('styles blocked'), trace: 'http.json' }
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
    test('lifecycle', [testName], 'LifecycleUITests/' + testName)
    const data = sim('get_app_container', 'dev.domport.playground', 'data')
    const frames = JSON.parse(readFileSync(join(data, 'Documents/observations.json')))
    const bundle = sim('get_app_container', 'dev.domport.playground', 'app')
    const binary = join(bundle, 'DomportPlayground.debug.dylib')
    const symbols = xc('nm', '-gj', binary).split('\n')
    for (const symbol of ['dp_flush_with_typography', 'dp_set_text_backend_v2', 'dp_image_bytes', 'dp_click']) {
      assert(symbols.includes('_' + symbol), 'Missing ' + symbol)
    }
    return { ...verify(frames), device, sdk: names, uiTest: testName, binary: digest(readFileSync(binary)) }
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
    async function waitFor(index) {
      const deadline = Date.now() + 45_000
      let result
      while (Date.now() < deadline) {
        const raw = text('exec-out', 'run-as', pkg, 'cat', 'files/lifecycle.json')
        if (raw.startsWith('{')) {
          result = JSON.parse(raw)
          json('frames.json', result)
          assert.equal(result.sha, sha)
          assert.equal(result.error, null)
          if (result.frames.length > index) {
            assert.equal(result.frames[index].phase, phases[index])
            return result.frames
          }
        }
        await delay(180)
      }
      throw Error('No native snapshot for ' + phases[index] + ' ' + JSON.stringify(result))
    }
    let frames
    for (const i of phases.keys()) {
      frames = await waitFor(i)
      await delay(150)
      const png = adb('exec-out', 'screencap', '-p')
      assert.equal(png.readUInt32BE(), 0x89504e47)
      save('frame-' + i + '.png', png)
      if (i + 1 !== phases.length) {
        const { tapX, tapY } = frames[i]
        shell('input', 'tap', String(tapX), String(tapY))
      }
    }
    json('observations.json', { ...verify(frames), sha, platform, stage, serial, fingerprint, abi,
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
