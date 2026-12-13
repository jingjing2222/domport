import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { androidImage, digest } from '../../harness/evidence.mjs'

export async function android({ out, stage, sha, platform }, source, fixture) {
  assert.equal(platform, 'android')
  assert(['integration', 'w13', 'candidate', 'main'].includes(stage))
  const exec = (tool, args, options = {}) => execFileSync(tool, args,
    { timeout: 60_000, maxBuffer: 32 << 20, ...options })
  assert.match(sha, /^[0-9a-f]{40}$/)
  assert.equal(exec('git', ['rev-parse', 'HEAD']).toString().trim(), sha)
  assert.equal(exec('git', ['status', '--porcelain', '--untracked-files=no']).length, 0)
  assert(isAbsolute(out))
  mkdirSync(dirname(out), { recursive: true })
  mkdirSync(out)
  const serial = process.env.ANDROID_SERIAL
  const adb = (...args) => exec('adb', ['-s', serial, ...args])
  const text = (...args) => adb(...args).toString().trim()
  const shell = (...args) => text('shell', ...args)
  const prop = key => shell('getprop', key)
  const pkg = 'dev.domport.layoutprobe'
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const save = (name, data) => writeFileSync(join(out, name), data)
  const json = (name, data) => save(name, JSON.stringify(data, null, 2) + '\n')
  let installed = false
  try {
    assert.match(serial ?? '', /^emulator-\d+$/)
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('sys.boot_completed'), '1')
    const abi = prop('ro.product.cpu.abi')
    const fingerprint = prop('ro.build.fingerprint')
    const pin = androidImage({ stage, abi, osBuild: fingerprint,
      screen: shell('wm','size'), density: shell('wm','density') })
    const args = ['--max-workers=2', '-PdomportAbi=' + abi, '-PdomportBuildSha=' + sha,
      '-PdomportLayoutProbe=true', ':domport-android:testDebugUnitTest', ':playground:assembleDebug']
    save('gradle.log', exec('./gradlew', args, { cwd: 'platforms/android', timeout: 900_000 }))
    const report = 'platforms/android/host/build/test-results/testDebugUnitTest/TEST-dev.domport.LayoutTest.xml'
    const xml = readFileSync(report, 'utf8')
    assert(xml.includes('name="layoutFieldsRequireNegotiationAndValidateEveryComponent"'))
    assert(!/<(skipped|failure|error)[ >]/.test(xml))
    save('tests.xml', xml)
    copyFileSync(source, join(out, 'layout.html'))
    assert.equal(digest(exec('unzip', ['-p', apk, 'assets/layout.html'])), fixture)
    assert.match(text('install', '-t', '-r', apk), /Success/)
    installed = true
    assert.match(shell('pm', 'clear', pkg), /Success/)
    save('launch.log', shell('am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity'))
    async function waitFor(ready) {
      let result
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const raw = text('exec-out', 'run-as', pkg, 'cat', 'files/layout.json')
        if (raw.startsWith('{')) {
          result = JSON.parse(raw)
          json('frames.json', result)
          assert.equal(result.sha, sha)
          assert.equal(result.sha256, fixture)
          assert.equal(result.error, null)
          if (ready(result)) return result
        }
        await delay(200)
      }
      throw Error('No matching native layout observation ' + JSON.stringify(result))
    }
    const first = await waitFor(data => data.frames.length === 1)
    const { tapX, tapY } = first.frames[0]
    const screenshot = adb('exec-out', 'screencap', '-p')
    assert.equal(screenshot.readUInt32BE(), 0x89504e47)
    save('portrait.png', screenshot)
    shell('input', 'tap', String(Math.round(tapX)), String(Math.round(tapY)))
    const result = await waitFor(data => data.closed)
    assert.equal(result.taps, 1)
    assert.deepEqual(result.frames.map(f => [f.orientation, f.imageWidth, f.imageHeight]), [
      ['portrait', 24, 12], ['portrait', 12, 24], ['landscape', 12, 24], ['portrait', 12, 24]
    ])
    let prior = 0
    for (const frame of result.frames) {
      assert.equal(frame.width > frame.height, frame.orientation === 'landscape')
      assert.equal(frame.generation, 1)
      assert(frame.contentBottom > 0 && frame.viewportHeight > 0)
      assert.equal(frame.rootScroll, frame.contentBottom > frame.viewportHeight)
      assert(Math.abs(frame.lineHeight - 60) < 1 && frame.revision > prior)
      prior = frame.revision
    }
    json('observations.json', { sha, stage, platform, fingerprint, abi, device: pin.model,
      apk: digest(readFileSync(apk)), fixture, trace: 'frames.json', tests: 'tests.xml' })
    json('result.json', { sha, status: 'PASS', evidence: 'observations.json' })
    console.log('Native layout, transformed tap, image replacement and two rotations passed')
  } catch (error) {
    save('failure.log', String(error.stack ?? error))
    json('result.json', { sha, status: 'FAIL', evidence: 'failure.log' })
    throw error
  } finally {
    if (installed) {
      shell('am', 'force-stop', pkg)
      assert.match(text('uninstall', pkg), /Success/)
    }
  }
}
