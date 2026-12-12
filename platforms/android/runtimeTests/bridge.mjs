import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function bridge({ sha, out, abi, serial }) {
  assert.match(serial, /^emulator-\d+$/)
  const pkg = 'dev.domport.bridgeprobe'
  const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
  const adb = (...args) => execFileSync('adb', ['-s', serial, ...args],
    { encoding: 'utf8', timeout: 90_000 }).trim()
  const build = execFileSync('./gradlew', ['--max-workers', '2', '-PdomportAbi=' + abi,
    '-PdomportBuildSha=' + sha, '-PdomportBridgeProbe=true', ':playground:assembleDebug'],
    { cwd: 'platforms/android', timeout: 900000, maxBuffer: 16 << 20 })
  writeFileSync(join(out, 'bridge-build.log'), build)
  if (adb('shell','pm','list','packages',pkg).split(/\r?\n/).includes('package:' + pkg)) {
    assert.match(adb('uninstall',pkg), /Success/)
  }
  assert.match(adb('install', '-t', apk), /Success/)
  try {
    adb('shell','am','start','-W','-n',pkg+'/dev.domport.example.MainActivity')
    const deadline = Date.now() + 45000
    let raw
    while (Date.now() < deadline) {
      raw = adb('exec-out','run-as',pkg,'cat','files/bridge.json')
      if (raw.startsWith('{')) break
      await delay(150)
    }
    assert(raw.startsWith('{'), 'No native bridge record')
    const data = JSON.parse(raw)
    writeFileSync(join(out,'bridge.json'),JSON.stringify(data,null,2)+'\n')
    assert.equal(data.sha,sha)
    assert.equal(data.bundleSha256,createHash('sha256')
      .update(readFileSync('examples/web/assets/extensions/app.js')).digest('hex'))
    assert.equal(data.error,null)
    assert.equal(data.children,0)
    const rows = key => data.events.filter(e=>e.type===key)
    const values = key => rows(key).map(e=>e.value)
    const empty = 'unavailable · unavailable · unavailable · unavailable'
    assert.deepEqual(values('title'),['Check extensions','ok · failed · unavailable · ok',
      'denied · denied · unavailable · cancelled','Check extensions',empty,
      'Check extensions','Check extensions',empty])
    assert.deepEqual(values('request').map(e=>e.capability),
      Array(3).fill(['domport.haptics','domport.haptics','domport.android.probe']).flat())
    assert.deepEqual(rows('request').map(e=>e.generation),[1,1,1,1,1,1,3,3,3])
    assert.equal(new Set(rows('request').map(e=>e.generation+'/'+e.value.id)).size,9)
    assert.deepEqual(values('cancel').sort(),values('request').slice(3,5).map(e=>e.id).sort())
    assert.deepEqual(values('completion').map(e=>e.result).sort(),[0,0,5,6])
    assert.deepEqual(values('retire'),[1,2,3,4])
    assert.deepEqual(values('closed'),[0])
    assert(rows('completion').every(e=>e.generation===1))
    return { bundleSha256:data.bundleSha256, trace:'bridge.json' }
  } finally {
    adb('shell','am','force-stop',pkg)
  }
}
