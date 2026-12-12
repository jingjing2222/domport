import { foreground, wakeEmulator } from '../../../examples/android/window.mjs'
import { bridge } from './bridge.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../../../', import.meta.url)))
const { values: options } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const { out, sha, stage, platform } = options
const serial = process.env.ANDROID_SERIAL
const pkg = 'dev.domport.playground'
const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
const runner = process.env.RUNNER ?? 'local-arm64'
const digest = data => createHash('sha256').update(data).digest('hex')
const exec = (app, args) => execFileSync(app, args, { timeout: 60000, maxBuffer: 32 << 20 })
const adb = (...args) => exec('adb', ['-s', serial, ...args])
const net = (...args) => adb(...args).toString().trim()
const shell = (...args) => net('shell', ...args)
const prop = name => shell('getprop', name)
assert.match(serial ?? '', /^emulator-\d+$/)
assert.equal(platform, 'android')
assert.equal(sha, exec('git', ['rev-parse', 'HEAD']).toString().trim())
assert(isAbsolute(out))
mkdirSync(dirname(out), { recursive: true })
mkdirSync(out)
const save = (name, data) => writeFileSync(join(out, name), data)
const json = (name, value) => save(name, JSON.stringify(value, null, 2) + '\n')
assert.equal(prop('ro.kernel.qemu'), '1')
assert.equal(prop('sys.boot_completed'), '1')
const abi = prop('ro.product.cpu.abi')
assert(['arm64-v8a', 'x86_64'].includes(abi))
const osBuild = prop('ro.build.fingerprint')
const screen = shell('wm', 'size')
const density = shell('wm', 'density')
const pins = JSON.parse(readFileSync('contracts/matrix/runners.json')).android.avdImages
const profile = pins.find(p => p.fingerprint === osBuild && screen.endsWith(p.screen) && density.endsWith(' ' + p.dpi))
const device = profile?.model ?? prop('ro.product.model')
const hardware = { abi, osBuild, screen, density, device, model: prop('ro.product.model'), avd: prop('ro.boot.qemu.avd_name') }
json('emulator.json', hardware)

const tmp = '/data/local/tmp/domport-views-' + process.pid + '.xml'
const point = JSON.parse(readFileSync('contracts/fixtures/input.json'))
function bounds(xml, selector) {
  const node = xml.match(/<node [^>]+/g)?.find(n => selector.test(n))
  assert(node, 'Control missing ' + selector)
  return node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number)
}
function tap(x, y) { shell('input', 'tap', String(Math.round(x)), String(Math.round(y))) }
function button(xml, selector) {
  const [x,y,right,bottom] = bounds(xml, selector)
  tap((x+right)/2, (y+bottom)/2)
}
async function capture(key) {
  const xml = await foreground(net, pkg, tmp, save, key)
  assert(!xml.includes('WebView'))
  const png = adb('exec-out', 'screencap', '-p')
  assert.equal(png.readUInt32BE(), 0x89504e47)
  save(key + '.png', png)
  return xml
}

function one(events, type) {
  const rows = events.filter(event => event.type === type)
  assert.equal(rows.length, 1, type + ' must be delivered exactly once')
  return rows[0]
}

async function run(variant, throwObserver = false) {
  const name = throwObserver ? 'observer' : variant ? 'variant' : 'standard'
  const filename = variant ? 'variant.js' : 'render.js'
  const source = readFileSync(variant ? 'platforms/android/runtime/assets/variant.js' : 'contracts/fixtures/render.js')
  const embedded = exec('unzip', ['-p', apk, 'assets/' + filename])
  assert(embedded.equals(source), 'APK source differs from input')
  const hash = digest(embedded)
  save(filename, embedded)
  const key = name + '-'
  if (shell('pm', 'list', 'packages', pkg).split(/\r?\n/).includes('package:' + pkg)) {
    assert.match(net('uninstall', pkg), /Success/)
  }
  assert.match(net('install', '-t', apk), /Success/)
  wakeEmulator(net)
  save(key + 'launch.txt', shell('am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity',
    '--ez', 'capture', 'true', '--ez', 'variant', String(variant), '--ez', 'throwObserver', String(throwObserver),
    '--es', 'runner', runner.replace(/[^A-Za-z0-9_.-]/g, '_'),
    '--es', 'avdProfile', "'" + device.replace(/[^a-zA-Z0-9_. -]/g, '') + "'"))
  async function until(type) {
    const deadline = Date.now() + 45000
    let rows = []
    while (Date.now() < deadline) {
      const text = net('exec-out', 'run-as', pkg, 'cat', 'files/runtime.jsonl')
      if (text.startsWith('{') && text.endsWith('}')) {
        rows = text.split('\n').map(line => JSON.parse(line))
        json(key + 'trace.json', rows)
        assert(!rows.some(e => e.type === 'error'), 'Native failure ' + text.slice(-420))
        if (rows.some(e => e.type === type)) return rows
      }
      await delay(125)
    }
    throw new Error('Missing ' + type + ' after ' + rows.map(row => row.type).join(','))
  }
  const initial = await until('initial-idle')
  const before = await capture(key + 'first')
  const panel = /content-desc="Domport native panel"/
  const [x,y,right,bottom] = bounds(before, panel)
  const first = one(initial, 'render-first').data
  assert.deepEqual([right-x,bottom-y], [first.widthPx,first.heightPx])
  tap(x + point.x * first.density, y + point.y * first.density)
  const tapped = await until('render-idle')
  const after = await capture(key + 'updated')
  const [u,v,r,b] = bounds(after, panel)
  const update = one(tapped, 'render-update').data
  assert.deepEqual([r-u,b-v], [update.widthPx,update.heightPx])
  button(after, /text="Reload"/i)
  await until('reload-idle')
  await until('stale-input')
  const loaded = await capture(key + 'reloaded')
  const [l,t,w,h] = bounds(loaded, panel)
  assert.deepEqual([w-l,h-t],[right-x,bottom-y])
  button(loaded, /text="Dispose"/i)
  const events = await until('execution-complete')
  assert(!(await capture(key + 'disposed')).includes('Domport native panel'))
  assert.equal(events[0].type, 'execution-start')
  assert.equal(events.at(-1).type, 'execution-complete')
  assert.notEqual(events[0].data.documentThread, events[0].data.uiThread)
  let last = 0n
  for (const [i,event] of events.entries()) {
    assert.equal(event.sha,sha)
    assert.equal(event.bundleSha256, hash)
    assert.equal(event.device,device)
    assert.equal(event.osBuild,osBuild)
    assert.equal(event.sequence, i+1)
    assert(BigInt(event.monotonicNs) >= last)
    last = BigInt(event.monotonicNs)
    assert.equal(event.engine,'domport')
    assert.equal(event.adapter,'android-view')
    assert.equal(event.surfaceId,events[0].surfaceId)
    assert.match(event.generation, /^[1-9]\d*$/)
    assert(!event.data.provisional && !event.data.mock && !event.data.fallback)
  }
  assert.equal(events.at(-1).data.exit,0)
  const read = one(events,'render-read')
  const input = one(events,'render-tap')
  const reread = one(events,'input-read')
  const next = one(events,'reload-first')
  const obsolete = one(events,'stale-input')
  const disposed = one(events,'closed')
  const width = variant ? 173 : 300
  const changed = variant ? 241 : 200
  const created = one(events,'render-first')
  const updated = one(events,'render-update')
  assert(read.sequence < created.sequence && created.sequence < input.sequence &&
    input.sequence < reread.sequence && reread.sequence < updated.sequence &&
    updated.sequence < one(events,'render-idle').sequence)
  for (const [e, expected] of [[read,width],[reread,changed],[one(events,'reload-read'),width]]) {
    assert.equal(e.data.synchronous,true)
    assert.equal(e.data.width,expected)
    assert.equal(e.elementId,'2')
  }
  for (const [row,expected] of [[first,width],[update,changed],[next.data,width]]) {
    assert.equal(row.width,expected)
    assert.equal(row.widthPx,Math.round(row.density * expected))
    assert.equal(row.height,48)
    assert.equal(row.children,1)
    assert.equal(row.totalCreations,1)
    assert.equal(row.class,'dev.domport.NativeBox')
    assert(row.attached)
  }
  assert.equal(first.argb,variant ? -65536 : -16776961)
  assert.equal(update.argb,-16776961)
  assert.equal(first.creations,1)
  assert.equal(update.creations,0)
  assert.equal(update.nativeObject,first.nativeObject)
  assert.equal(update.sameObject,true)
  assert.equal(next.data.sameObject,false)
  assert.equal(input.data.target,point.viewId)
  assert.equal(input.data.deliveries,1)
  assert.equal(input.data.source,'native')
  assert(Math.abs(input.data.x-point.x) <= 1/first.density && Math.abs(input.data.y-point.y) <= 1/first.density)
  assert.equal(input.generation,read.generation)
  assert.notEqual(next.generation,read.generation)
  assert.equal(obsolete.generation,next.generation)
  assert.equal(String(obsolete.data.oldGeneration),read.generation)
  assert.equal(obsolete.data.status,-3)
  assert.equal(disposed.data.children,0)
  assert.equal(disposed.data.detached,true)
  assert.equal(disposed.data.status,0)
  const acks=events.filter(e=>e.type==='ack')
  assert.deepEqual(acks.map(e=>[e.generation,e.data.revision]),[[read.generation,1],[read.generation,2],[next.generation,1]])
  assert(acks.every(e=>e.data.released && e.data.bytes>40))
  assert.equal(events.filter(e => e.type === 'observer-failed-after-commit').length, Number(throwObserver))
  for (const [i,type] of ['initial-idle','render-idle','reload-idle'].entries()) {
    const idle = one(events, type)
    assert(idle.sequence > acks[i].sequence && idle.data.batches === 0)
    assert.equal(idle.data.revision, acks[i].data.revision)
    assert(BigInt(idle.data.frameNs) > 0n && BigInt(idle.data.frameNs) <= BigInt(idle.monotonicNs))
  }
  return {name,sha256:hash, before:width, after:changed, trace:key+'trace.json'}
}

try {
  const gradle = execFileSync('./gradlew',['--max-workers','2','-PdomportAbi='+abi,
    '-PdomportBuildSha='+sha,':domport-android:testDebugUnitTest',':playground:assembleDebug'],
    { cwd:'platforms/android',timeout:900000,maxBuffer:16<<20 })
  save('gradle.log',gradle)
  const lib = exec('unzip',['-p',apk,'lib/'+abi+'/libdomport_android.so'])
  assert.equal(lib.readUInt32BE(),0x7f454c46)
  const cases = [await run(false),await run(true),await run(false,true)]
  const apkDigest = digest(readFileSync(apk))
  const queue = await bridge({sha,out,abi,serial})
  json('observations.json',{sha,stage,platform,device,osBuild,abi,apk:apkDigest,runtime:digest(lib),cases,queue})
  json('result.json',{sha,status:'PASS',evidence:'observations.json'})
  console.log('Native Android JNI',sha,cases)
} catch (error) {
  save('failure.log',String(error.stack ?? error))
  json('result.json',{sha,status:'FAIL',evidence:'failure.log'})
  throw error
} finally {
  shell('rm','-f',tmp)
  shell('am','force-stop',pkg)
}
