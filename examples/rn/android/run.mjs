import assert from 'node:assert/strict'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { digest, exec, logged, readRows } from '../native.mjs'

import { androidImage } from '../../../tests/harness/evidence.mjs'

export async function android({ sha, stage, standard, work, out, app, sourceBytes, bundle, recovery = false }) {
  const serial = process.env.ANDROID_SERIAL
  assert.match(serial ?? '', /^emulator-\d+$/, 'Set ANDROID_SERIAL to the dedicated Android emulator')
  const adb = (...args) => exec('adb', '-s', serial, ...args)
  const shell = (...args) => adb('shell', ...args).toString().trim()
  const prop = key => shell('getprop', key)
  assert.equal(prop('ro.kernel.qemu'), '1')
  assert.equal(prop('sys.boot_completed'), '1')
  const abi = prop('ro.product.cpu.abi')
  const osBuild = prop('ro.build.fingerprint')
  const pin = androidImage({ stage, abi, osBuild,
    screen: shell('wm', 'size'), density: shell('wm', 'density') })
  const build = join(work, 'build')
  logged(join(out, 'gradle.log'), 'platforms/android/gradlew', [
    '--max-workers', '2', '-p', 'examples/rn/android', '-PdomportAbi=' + abi, '-PdomportPackage=' + app,
    '-PdomportAssets=' + join(work, 'assets'), '-PdomportRNOut=' + build,
    ...(recovery ? ['-PdomportRecoveryProbe', '-PdomportRemoteTestCA'] : []),
    '-PdomportBuildSha=' + sha, ':application:assembleRelease'
  ])
  const apk = join(build, 'application/outputs/apk/release/application-release.apk')
  const read = name => exec('unzip', '-p', apk, 'assets/' + name)
  if (recovery) assert.ok(read('bundled.dpk').equals(readFileSync(join(work, 'assets/bundled.dpk'))))
  assert.ok(read('input.json').equals(sourceBytes))
  assert.ok(read('index.android.bundle').equals(bundle))
  for (const library of ['reactnative','hermesvm','appmodules','domport_android']) {
    const files = exec('unzip', '-Z1', apk).toString().split('\n')
    assert.ok(files.includes('lib/' + abi + '/lib' + library + '.so'), 'Missing ' + library)
  }

  const temporary = '/data/local/tmp/' + app + '.xml'
  const trace = () => adb('exec-out', 'run-as', app, 'cat', 'files/trace.jsonl')
  const save = (file, value) => writeFileSync(join(out, file), value)
  const foreground = () => {
    const line = shell('dumpsys', 'activity', 'activities').split('\n')
      .find(row => /(?:topResumedActivity|mResumedActivity)/.test(row))
    assert.ok(line?.includes(app + '/'), 'RN example lost foreground')
  }
  async function wait(label, check) {
    const until = Date.now() + 30000
    while (Date.now() < until) {
      let rows
      try { rows = readRows(trace()) } catch { await delay(120); continue }
      const failure = rows.find(event => event.type === 'error')
      if (failure) throw new Error('Native host error ' + failure.code)
      const found = check(rows)
      if (found) return found
      await delay(100)
    }
    throw new Error('Timed out awaiting ' + label)
  }
  function capture(key, status) {
    foreground()
    shell('uiautomator', 'dump', temporary)
    const xml = shell('cat', temporary)
    save(key + '.xml', xml)
    assert.ok(xml.includes('package="' + app + '"') && xml.includes('text="' + status + '"'),
      'Missing RN status ' + status)
    foreground()
    save(key + '.png', adb('exec-out', 'screencap', '-p'))
    return xml
  }
  function tap(x, y) {
    foreground()
    shell('input', 'tap', String(Math.round(x)), String(Math.round(y)))
  }
  function press(xml, name) {
    const node = xml.match(/<node [^>]+>/g)?.find(s => s.includes('content-desc="' + name + '"'))
    const [, x, y, u, v] = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) ?? []
    assert.ok(Number(u) > Number(x) && Number(v) > Number(y), 'Missing control ' + name)
    tap((Number(x) + Number(u)) / 2, (Number(y) + Number(v)) / 2)
  }

  assert.equal(shell('pm', 'list', 'packages', app), '')
  let installed = false
  try {
    assert.match(adb('install', '-t', apk).toString(), /Success/)
    installed = true
    assert.match(shell('am', 'start', '-W', '-n', app + '/dev.domport.example.DocumentActivity'), /Status: ok/)
    for (const generation of [1,2]) {
      const find = (type, revision) => wait(type, rows => rows.find(event =>
        event.type === type && event.generation === generation && event.revision === revision))
      await find('mount', 1)
      await wait('presented', rows => rows.some(event => event.type === 'presented' &&
        event.generation === generation && (!standard || event.revision === 1)))
      const status = 'Presented ' + generation
      let tree
      if (standard || recovery) {
        if (recovery) {
          await wait('activation', () => {
            try {
              const rows = readRows(adb('exec-out', 'run-as', app, 'cat', 'files/launches.jsonl'))
              return rows.some(row => row.generation === generation)
            } catch { return false }
          })
        }
        const frame = await find('frame', 1)
        assert.ok(frame.pxWidth > 0 && frame.pxHeight > 0)
        capture(generation + '-before', status)
        tap(frame.x + frame.pxWidth / 2, frame.y + frame.pxHeight / 2)
        await find('frame', 2)
        tree = capture(generation + '-after', status)
      } else {
        tree = capture(generation + '-document', status)
      }
      press(tree, generation === 1 ? 'Reload' : 'Dispose')
    }
    await wait('closed', rows => rows.some(row => row.type === 'closed'))
    capture('closed', 'Closed')
    save('trace.jsonl', trace())
    if (recovery) save('launches.jsonl', adb('exec-out', 'run-as', app, 'cat', 'files/launches.jsonl'))
    return { device: pin.model + ' ' + serial, osBuild, apkSha256: digest(readFileSync(apk)),
      abi, api: pin.api, package: app, smoke: pin.smoke === true }
  } catch (error) {
    if (installed) {
      try { save('failure-trace.jsonl', trace()) } catch {}
    }
    throw error
  } finally {
    try { shell('rm', '-f', temporary) } finally {
      if (installed) assert.match(adb('uninstall', app).toString(), /Success/)
    }
  }
}
