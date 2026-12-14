// A repeatable device-independent check of both input paths. It cannot
// provide human, physical, perceived-feedback or assistive-use evidence.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { applicationId } from '../devices/identity.mjs'
import { runners } from '../../../harness/evidence.mjs'

function exec(tool, ...args) {
  const child = spawnSync(tool, args, { timeout: 300000, maxBuffer: 32 << 20 })
  assert.equal(child.status, 0, 'Rehearsal command failed for ' + tool)
  return child.stdout.toString().trim()
}

async function result(read) {
  const deadline = performance.now() + 75000
  while (performance.now() < deadline) {
    let bytes
    try { bytes = read() } catch {}
    if (bytes?.startsWith('{')) return JSON.parse(bytes)
    await delay(300)
  }
  throw new Error('Rehearsal timed out before the application recorded a result')
}

export async function rehearsal({ platform, plan, artifact, activity }) {
  assert(plan.mode === 'rehearsal' || (platform === 'android' && plan.mode === 'android-auto'))
  const pkg = applicationId(plan.appId)
  if (platform === 'android') {
    const serial = process.env.ANDROID_SERIAL
    assert.match(serial ?? '', /^emulator-\d+$/)
    const adb = (...args) => exec('adb', '-s', serial, ...args)
    const prop = key => adb('shell', 'getprop', key)
    assert.equal(prop('ro.kernel.qemu'), '1')
    assert.equal(prop('ro.build.fingerprint'), runners.android.avdImages[0].fingerprint)
    assert.equal(adb('shell', 'pm', 'list', 'packages', pkg), '')
    assert.match(adb('install', '-t', artifact), /Success/)
    try {
      assert.match(adb('shell', 'am', 'start', '-W', '-n', pkg + '/' + activity), /Status: ok/)
      return await result(() => adb('exec-out', 'run-as', pkg, 'cat', 'files/interaction.json'))
    } finally {
      assert.match(adb('uninstall', pkg), /Success/)
    }
  }
  assert.equal(platform, 'ios')
  const ctl = (...args) => exec('xcrun', 'simctl', ...args)
  const existing = process.env.DOMPORT_SIMULATOR
  const device = existing || ctl('create', 'Domport-input-' + process.pid,
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', 'com.apple.CoreSimulator.SimRuntime.iOS-26-5')
  const sim = (op, ...args) => ctl(op, device, ...args)
  let installed = false
  try {
    if (!existing) sim('bootstatus', '-b')
    const booted = JSON.parse(ctl('list', 'devices', 'booted', '-j'))
    assert(booted.devices['com.apple.CoreSimulator.SimRuntime.iOS-26-5'].some(row => row.udid === device &&
      row.deviceTypeIdentifier === 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro'))
    assert(!sim('listapps').includes(pkg))
    sim('install', artifact)
    installed = true
    sim('launch', pkg)
    const data = sim('get_app_container', pkg, 'data')
    return await result(() => readFileSync(join(data, 'Documents/interaction.json'), 'utf8'))
  } finally {
    if (existing) {
      if (installed) sim('uninstall', pkg)
    } else {
      try { sim('shutdown') } finally { sim('delete') }
    }
  }
}
