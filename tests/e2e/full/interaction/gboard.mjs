import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { runners } from '../../../harness/evidence.mjs'
import { launcherFocused } from '../../../bench-startup/android/control.mjs'
import { applicationId } from '../devices/identity.mjs'
import { sha256 } from './assets.mjs'

// Coordinates are valid only for this disposable image, density, keyboard
// version and two-set layout. Never select an arbitrary attached handset.
const ime = 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME'
const subtype = -1906255757
const pin = {
  fingerprint: runners.android.avdImages[0].fingerprint, avd: 'domport-ime',
  model: 'sdk_gphone64_arm64', width: 1080, height: 2424, density: 420,
  version: '15.1.08.726012951-preload-arm64-v8a', versionCode: 163542534
}
const points = [[379, 1740], [856, 1893]]
const caps = [
  '08b2ae9991ac45af5019cbeb7c0a4f45024b42629a735a06ba9b031f09ff2c30',
  '7e6a5c71ddfc0d32d854c775ebf3a4d50ac782baf0c2ecb83a3553773be80686'
]

// A visible IME inset can precede the actual key surfaces during a cold
// start. Inspect only the two fixed keycaps on this account-free AVD. No
// screenshot, text from the field or suggestion strip leaves this function.
export function keycaps(pixels) {
  const { width, height } = pin
  assert.equal(pixels.length, 16 + width * height * 4)
  assert.equal(pixels.readUInt32LE(0), width)
  assert.equal(pixels.readUInt32LE(4), height)
  assert.equal(pixels.readUInt32LE(8), 1) // RGBA_8888
  return points.map(([cx, cy]) => {
    const mask = Buffer.alloc(64 * 76)
    let index = 0
    for (let y = cy - 38; y < cy + 38; y++) {
      for (let x = cx - 32; x < cx + 32; x++) {
        mask[index++] = Number(pixels[16 + (y * width + x) * 4] < 125)
      }
    }
    return sha256(mask)
  })
}

const fields = [['plain', 'baseline'], ['plain', 'document'], ['react', 'document']]
const taps = fields.flatMap(([phase, target]) => [0, 1, 2, 3].map(value => ({ phase, target, value })))

export function checkFocus(focus, pkg) {
  applicationId(pkg)
  assert.match(focus.trim(), /^mCurrentFocus=Window\{[a-f0-9]+ u0 [^ ]+\}$/)
  assert.equal(focus.trim().split(' ')[2], pkg + '/dev.domport.example.MainActivity}')
}

function checkEditor({ phase, data }, step) {
  assert.deepEqual([phase, data.target, data.value], [step.phase, step.target, step.value])
  assert.equal(data.ime, ime)
  assert.equal(data.language, 'ko-KR')
  assert.equal(data.subtype, subtype)
  assert.equal(data.active, true)
  assert.equal(data.shown, true)
}

export function verifyGboardSteps(rows) {
  const steps = rows.filter(row => row.name === 'ime-step')
  assert.equal(steps.length, 15)
  for (const [index, [phase, target]] of fields.entries()) {
    const start = index * 5
    const seen = steps.slice(start, start + 5)
    for (const [value, { phase: scene, data }] of seen.entries()) {
      checkEditor({ phase: scene, data }, { phase, target, value })
      const end = [0, 1, 1, 1, 2][value]
      assert.deepEqual(data.selection, [end, end])
      // The pinned two-set layout keeps both syllables in one composing range.
      assert.deepEqual(data.marked, value === 0 ? [-1, -1] : [0, end])
    }
  }
}

export function verifyGboardEvents(events) {
  const carets = [0, 1, 1, 1, 2]
  const event = (name, value, editing = false) =>
    [name, 1, value, carets[value], carets[value], editing ? 'insertCompositionText' : '', editing, true]
  const expected = [['focus', 1, 0, 0, 0, '', false, false], event('compositionstart', 0)]
  for (let i = 0; i < 4; i++) {
    expected.push(event('compositionupdate', i), event('beforeinput', i, true), event('input', i + 1, true))
  }
  expected.push(event('compositionend', 4))
  assert.deepEqual(events.slice(0, expected.length), expected, 'Gboard must deliver four trusted composition edits')
  assert(events.slice(expected.length).every(([name, , , , , , active]) =>
    !name.startsWith('composition') && active === false), 'Gboard composition must finish before deletion')
}

export function verifyGboard(driver, plan, bytes) {
  assert.equal(plan.mode, 'android-keyboard')
  assert.deepEqual(driver.device, pin)
  for (const key of ['sha', 'appId', 'nonce', 'digest', 'mode']) assert.equal(driver[key], plan[key])
  assert.match(driver.binary, /^[a-f0-9]{64}$/)
  assert.equal(driver.trace, sha256(bytes))
  const raw = JSON.parse(bytes)
  for (const key of ['sha', 'appId', 'nonce', 'digest', 'mode']) assert.equal(raw[key], plan[key])
  assert.equal(raw.build, pin.fingerprint)
  assert.equal(raw.model, pin.model)
  assert.equal(driver.keys.length, taps.length)
  verifyGboardSteps(raw.rows)
  const ready = raw.rows.filter(row => row.name === 'ime-step' && row.data.value !== 4)
  assert.equal(ready.length, taps.length)
  for (const [i, step] of taps.entries()) {
    const { before, point, focused, selected } = driver.keys[i]
    assert.equal(focused, plan.appId)
    assert.deepEqual(driver.keys[i].keycaps, caps)
    assert.equal(selected, subtype)
    assert.deepEqual(point, points[i % 2])
    checkEditor(before, step)
    assert.deepEqual(before, { nonce: plan.nonce, phase: ready[i].phase, data: ready[i].data })
  }
}

export function emulatorSerial(value) {
  assert.match(value ?? '', /^emulator-\d+$/)
  return value
}

export async function runGboard({ plan, artifact, activity, binary }) {
  assert.equal(plan.mode, 'android-keyboard')
  const pkg = applicationId(plan.appId)
  const serial = emulatorSerial(process.env.ANDROID_SERIAL)
  const adb = (...args) => execFileSync('adb', ['-s', serial, ...args],
    { timeout: 60000, maxBuffer: 12 << 20, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const shell = (...args) => adb('shell', ...args)
  const prop = key => shell('getprop', key)
  assert.equal(adb('emu', 'avd', 'name').split(/\r?\n/)[0], pin.avd)
  assert.equal(prop('ro.kernel.qemu'), '1')
  const info = shell('dumpsys', 'package', ime.split('/')[0])
  const device = {
    fingerprint: prop('ro.build.fingerprint'), avd: prop('ro.boot.qemu.avd_name'), model: prop('ro.product.model'),
    width: pin.width, height: pin.height, density: pin.density,
    version: info.match(/versionName=(\S+)/)?.[1], versionCode: Number(info.match(/versionCode=(\d+)/)?.[1])
  }
  assert.deepEqual(device, pin)
  assert.equal(shell('wm', 'size'), 'Physical size: ' + pin.width + 'x' + pin.height)
  assert.equal(shell('wm', 'density'), 'Physical density: ' + pin.density)
  assert.equal(prop('sys.boot_completed'), '1')
  const home = shell('cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN',
    '-c', 'android.intent.category.HOME')
  assert(launcherFocused(shell('dumpsys', 'window', 'displays'), home))
  assert.equal(shell('pm', 'list', 'packages', pkg), '')
  assert.match(adb('install', '-t', artifact), /Success/)
  const keys = []
  try {
    assert.match(shell('am', 'start', '-W', '-n', pkg + '/' + activity), /Status: ok/)
    const read = "if test -s files/interaction.json; then cat files/interaction.json; " +
      "elif test -s files/keyboard.json; then cat files/keyboard.json; fi"
    const deadline = performance.now() + 315000
    while (performance.now() < deadline) {
      const json = shell("run-as " + pkg + " sh -c '" + read + "'")
      if (!json) { await delay(250); continue }
      const before = JSON.parse(json)
      if (before.rows) {
        const { sha, appId, nonce, mode, digest } = plan
        return { raw: before, driver: { sha, appId, nonce, mode, digest, device, binary, keys,
          trace: sha256(Buffer.from(JSON.stringify(before) + '\n')) } }
      }
      const step = taps[keys.length]
      if (!step || before.phase !== step.phase || before.data.target !== step.target || before.data.value !== step.value) {
        await delay(250)
        continue
      }
      assert.equal(before.nonce, plan.nonce)
      checkEditor(before, step)
      checkFocus(shell("dumpsys window displays | grep -m1 'mCurrentFocus='"), pkg)
      const visible = keycaps(execFileSync('adb', ['-s', serial, 'exec-out', 'screencap'],
        { timeout: 30000, maxBuffer: 12 << 20, stdio: ['ignore', 'pipe', 'ignore'] }))
      if (!visible.every((value, i) => value === caps[i])) {
        await delay(250)
        continue
      }
      // Do not send keys if the keyboard was switched, hidden or obscured.
      const [avd, current, selected, shown, focus] = shell(
        "getprop ro.boot.qemu.avd_name; settings get secure default_input_method; " +
        "settings get secure selected_input_method_subtype; dumpsys input_method | grep -m1 'mInputShown='; " +
        "dumpsys window displays | grep -m1 'mCurrentFocus='").split(/\r?\n/).map(row => row.trim())
      assert.equal(avd, pin.avd)
      assert.equal(current, ime)
      assert.equal(Number(selected), subtype)
      assert.equal(shown, 'mInputShown=true')
      checkFocus(focus, pkg)
      const point = points[keys.length % 2]
      shell('input', 'tap', ...point.map(String))
      keys.push({ before, point, keycaps: visible, focused: pkg, selected: Number(selected) })
    }
    throw new Error('Korean input deadline exceeded')
  } finally {
    assert.match(adb('uninstall', pkg), /Success/)
  }
}
