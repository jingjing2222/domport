import { foreground, wakeEmulator } from './window.mjs'
import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { verify } from './verify.mjs'

const [out, sha] = process.argv.slice(2)
const device = process.env.ANDROID_SERIAL
assert.match(device ?? '', /^emulator-\d+$/)
const pkg = 'dev.domport.playground'
const adb = (...args) => execFileSync('adb', ['-s', device, ...args], {
  timeout: 60000, maxBuffer: 32 * 1024 * 1024
})
const net = (...args) => adb(...args).toString().trim()
const save = (key, bytes) => writeFileSync(join(out, key), bytes)
const tmp = '/data/local/tmp/domport-tree-' + process.pid + '.xml'
async function read(count) {
  const end = Date.now() + 30000
  while (Date.now() < end) {
    const text = net('exec-out', 'run-as', pkg, 'cat', 'files/mount.jsonl')
    if (text.startsWith('{') && text.endsWith('}')) {
      const trace = text.split('\n').map(line => JSON.parse(line))
      if (trace.length >= count) {
        save('trace.jsonl', text + '\n')
        return trace
      }
    }
    await delay(100)
  }
  throw new Error('Missing provisional observations at step ' + count)
}
async function capture(step) {
  const xml = await foreground(net, pkg, tmp, save, step)
  assert(!xml.includes('WebView'))
  const png = adb('exec-out', 'screencap', '-p')
  assert.equal(png.readUInt32BE(), 0x89504e47)
  save(step + '.png', png)
  return xml
}
function bounds(xml, marker) {
  const node = xml.match(/<node [^>]+/g).find(s => marker.test(s))
  assert(node, 'Control missing ' + marker)
  return node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number)
}
const tap = (x, y) => adb('shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y)))
const apk = 'examples/android/build/outputs/apk/debug/playground-debug.apk'
const apkHash = createHash('sha256').update(readFileSync(apk)).digest('hex')
assert.equal(net('shell', 'getprop', 'sys.boot_completed'), '1')
assert.match(net('shell', 'getprop', 'ro.kernel.qemu'), /^1$/)
const installed = net('shell', 'pm', 'list', 'packages', pkg).split(/\r?\n/)
if (installed.includes('package:' + pkg)) adb('uninstall', pkg)
try {
  assert.match(net('install', '-t', apk), /Success/)
  wakeEmulator(net)
  save('launch.txt', net('shell', 'am', 'start', '-W', '-n', pkg + '/dev.domport.example.MainActivity',
    '--es', 'buildSha', sha, '--es', 'runner', process.env.RUNNER ?? 'local-arm64'))
  const [created] = await read(1)
  const before = await capture('created')
  const [x, y, right, bottom] = bounds(before, /content-desc="Provisional blue view"/)
  assert.deepEqual([right - x, bottom - y], [created.data.widthPx, created.data.heightPx])
  const input = JSON.parse(readFileSync('contracts/fixtures/input.json'))
  tap(x + input.x * created.data.density, y + input.y * created.data.density)
  const updated = (await read(3))[2]
  const after = await capture('updated')
  const [u, v, r, b] = bounds(after, /content-desc="Provisional blue view"/)
  assert.deepEqual([r - u, b - v], [updated.data.widthPx, updated.data.heightPx])
  const [l, t, w, h] = bounds(after, /text="dispose"/i)
  tap((l + w) / 2, (t + h) / 2)
  const rows = await read(4)
  assert(!(await capture('disposed')).includes('Provisional blue view'))
  verify(rows, sha)
  // Exercise the Android posted-click queue separately from the UI tap.
  adb('shell', 'am', 'start', '-S', '-W', '-n', pkg + '/dev.domport.example.MainActivity', '--ez', 'testStaleRoot', 'true')
  let root
  const deadline = Date.now() + 20000
  while (!root && Date.now() < deadline) {
    const text = net('exec-out', 'run-as', pkg, 'cat', 'files/root.json')
    if (text.startsWith('{') && text.endsWith('}')) root = JSON.parse(text)
    else await delay(100)
  }
  save('root.json', JSON.stringify(root))
  const { scroll, reattach, ...clicks } = root
  assert.deepEqual(reattach, {
    first: true, from: 1, to: 0, detaches: 1, same: true,
    attached: true, laidOut: true, unchangedMeasures: 0,
    beforeShift: 0, afterShift: 1, branchLeft: 0
  })
  assert.deepEqual(clicks, { stale: 0, received: 1, target: 1, generation: 3 })
  const viewport = [8, 7, 160, 100]
  assert.deepEqual(scroll, [
    { viewport, content: [13, 12, 114, 360], nested: [4, 5, 26, 31], range: 272 },
    { viewport, content: [12, 11, 115, 361], nested: [5, 6, 25, 30], range: 272 },
    { viewport, content: [6, 9, 140, 220], nested: [5, 6, 25, 30], range: 129 },
    { viewport, content: [-4, -7, 160, 140], nested: [5, 6, 25, 30], range: 33 }
  ])
  save('result.json', JSON.stringify({ sha, apkHash, status: 'PASS', evidence: 'trace.jsonl', engine: 'contract', provisional: true }, null, 2))
  console.log('Provisional Android ViewGroup, one object, one real input at view 2, 300 to 200 CSS px, removed', sha)
} finally {
  adb('shell', 'rm', '-f', tmp)
  adb('shell', 'am', 'force-stop', pkg)
}
