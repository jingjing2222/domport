import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runners } from '../../harness/evidence.mjs'
import { inspectDevice, withPhysicalApp } from '../../e2e/full/devices/index.mjs'
import { Unavailable, applicationId } from '../../e2e/full/devices/identity.mjs'
import { cells, plan } from '../plan.mjs'
import { build } from './build.mjs'
import { archiveIOSSources, checkRows } from './evidence.mjs'
export { checkClock, checkRows } from './evidence.mjs'

function cli(tool, ...args) {
  const task = spawnSync(tool, args, { timeout: 180000, maxBuffer: 4 << 20,
    stdio: ['ignore', 'pipe', 'pipe'] })
  if (task.status !== 0) throw new Unavailable('Unable to complete a local iOS runner operation')
  return task.stdout.toString().trim()
}
const remove = path => rmSync(path, { recursive: true, force: true })
const scratch = () => mkdtempSync(join(tmpdir(), 'domport-startup-'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })

export async function simulation({ appId, runnerId, artifact }, execute) {
  const ctl = (...args) => cli('xcrun', 'simctl', ...args)
  const selected = process.env.DOMPORT_SIMULATOR
  const model = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro'
  const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-' + runners.ios.simulator.os.replace('.', '-')
  const device = selected || ctl('create', 'Domport-startup-' + process.pid, model, runtime)
  const sim = (operation, ...args) => ctl(operation, device, ...args)
  let owned = false
  try {
    if (!selected) sim('bootstatus', '-b')
    assert(JSON.parse(ctl('list', 'devices', 'booted', '-j')).devices[runtime]?.some(dev =>
      dev.udid === device && dev.deviceTypeIdentifier === model), 'Select a pinned iPhone simulator')
    const installed = sim('listapps')
    assert(!installed.includes(appId) && !installed.includes(runnerId), 'Startup test IDs already installed')
    sim('install', artifact)
    owned = true
    const read = async name => {
      const file = join(sim('get_app_container', appId, 'data'), 'Documents', name)
      return existsSync(file) ? readFileSync(file) : null
    }
    return await execute('platform=iOS Simulator,id=' + device, read)
  } finally {
    if (!selected) {
      try { sim('shutdown') } finally { sim('delete') }
    } else if (owned) {
      try { if (sim('listapps').includes(runnerId)) sim('uninstall', runnerId) }
      finally { if (sim('listapps').includes(appId)) sim('uninstall', appId) }
    }
  }
}

// The UI test runner has its own signed application ID in addition to the
// app that the shared device session installs. Check that exact ID before
// starting Xcode, and remove only our own runner on exit.
export async function phone({ artifact, appId, runnerId, sha }, execute) {
  assert.equal(runnerId, applicationId(appId) + '.uitests.xctrunner')
  return withPhysicalApp({ platform:'ios', appId, artifact, sha }, async session => {
    const device = process.env.DOMPORT_IOS_DEVICE
    const ctl = (...args) => cli('xcrun', 'devicectl', 'device', ...args, '--device', device, '--quiet')
    const present = () => {
      const dir = scratch()
      try {
        const file = join(dir, 'result.json')
        ctl('info', 'apps', '--include-all-apps', '--bundle-id', runnerId, '--json-output', file)
        const report = JSON.parse(readFileSync(file))
        assert.equal(report.info?.outcome, 'success')
        assert(Array.isArray(report.result?.apps))
        return report.result.apps.length > 0
      } finally { remove(dir) }
    }
    assert(!present(), 'Temporary iOS test runner already installed')
    const read = async name => {
      try { return await session.read('Documents/' + name, { timeoutMs: 2500 }) }
      catch (error) {
        if (error instanceof Unavailable) return null
        throw error
      }
    }
    try { return await execute('platform=iOS,id=' + device, read) }
    finally {
      if (present()) {
        ctl('uninstall', 'app', runnerId)
        assert(!present(), 'Temporary iOS test runner was not removed')
      }
    }
  })
}

export function launched(work, xctestrun, destination, timeout) {
  const task = spawn('xcodebuild', ['test-without-building', '-xctestrun', xctestrun,
    '-destination', destination, '-parallel-testing-enabled', 'NO', '-test-timeouts-enabled', 'NO',
    '-resultBundlePath', join(work, 'Private.xcresult'), '-only-testing:DomportUITests/StartupTests/testAll'],
  { cwd: work, stdio: ['ignore','pipe','pipe'], timeout, killSignal: 'SIGTERM' })
  // Retain only the in-app batch marker. Tool diagnostics may contain
  // provisioning identities, device details and private paths.
  const state = { task, exit: undefined, available: new Set() }
  for (const stream of [task.stdout, task.stderr]) {
    let tail = ''
    stream.setEncoding('utf8')
    stream.on('data', part => {
      const text = tail + part
      for (const match of text.matchAll(/DOMPORT_STARTUP_CELL (\d+)\s/g)) state.available.add(Number(match[1]))
      tail = text.slice(-80)
    })
  }
  state.finished = new Promise(resolve => {
    const finish = code => {
      if (state.exit === undefined) {
        state.exit = code ?? -1
        resolve()
      }
    }
    task.once('error', () => finish(-1))
    task.once('close', finish)
  })
  return state
}

export async function collect({ out, work, sha, schedule, onBatch, built, appId }) {
  const dir = join(out, 'ios')
  mkdirSync(dir, { mode: 0o700 })
  const actions = schedule.physical ? phone : simulation
  const groups = cells(schedule)
  const metadata = { binary: built.binary, archive: built.archive, sha, physical: schedule.physical,
    stage: schedule.stage, appId, architecture: 'arm64', configuration: 'Release', cells: groups.length }
  save(join(dir, 'build.json'), metadata)
  const directory = schedule.physical ? process.env.DOMPORT_IOS_INSTRUMENTS_DIR : undefined
  if (directory) assert(isAbsolute(directory))
  const count = await actions({ ...built, appId, sha }, async (destination, read) => {
    const state = launched(work, built.xctestrun, destination, 120000 + schedule.trials.length * 55000)
    let done = 0
    try {
      for (const [cell, expected] of groups.entries()) {
        if (directory) {
          const until = performance.now() + (cell ? 22000 : 120000)
          while (state.exit === undefined && performance.now() < until) {
            const target = await read('capture-' + cell + '.json')
            if (target) {
              const receipt = JSON.parse(target)
              assert(receipt.sha === sha && receipt.cell === cell && Number.isSafeInteger(receipt.pid) && receipt.pid > 0)
              save(join(dir, 'capture-' + cell + '.json'), { sha, cell, appId, pid: receipt.pid })
              break
            }
            await delay(500)
          }
        }
        // The app commits a complete cell atomically. A missing marker in
        // buffered Xcode output cannot hide a file that was already written.
        let nextProbe = performance.now() + expected.length * 5000
        let bytes
        for (;;) {
          if (state.exit !== undefined || state.available.has(cell) || performance.now() >= nextProbe) {
            bytes = await read('cell-' + cell + '.json')
            if (bytes?.length || state.exit !== undefined) break
            nextProbe = performance.now() + 10000
          }
          await Promise.race([state.finished, delay(1000)])
        }
        if (!bytes?.length) {
          const partial = []
          for (const trial of expected) {
            const record = await read('row-' + trial.index + '.json')
            if (!record?.length) break
            partial.push(JSON.parse(record))
          }
          if (partial.length) {
            save(join(dir, 'partial-' + cell + '.json'), partial)
            checkRows(partial, expected, sha, true)
          }
          throw new Error('Incomplete iOS startup cell ' + cell + ', retained ' + partial.length + ' rows')
        }
        const rows = JSON.parse(bytes)
        writeFileSync(join(dir, 'cell-' + cell + '.json'), bytes, { flag: 'wx', mode: 0o600 })
        checkRows(rows, expected, sha)
        await onBatch(rows)
        done += rows.length
      }
      await state.finished
      assert.equal(state.exit, 0, 'iOS UI test run did not finish cleanly')
      return done
    } finally {
      if (state.exit === undefined) {
        state.task.kill('SIGTERM')
        await state.finished
      }
    }
  })
  if (directory) {
    // Wait outside the device session. The last trace can take time to
    // finalize, but the phone and its temporary apps are already released.
    const until = performance.now() + 180000
    const last = join(directory, String(groups.length - 1))
    while (performance.now() < until && !existsSync(join(last, 'capture.trace')) &&
           !existsSync(join(last, 'os-signpost.xml'))) await delay(1000)
  }
  const sources = archiveIOSSources({ out, schedule, metadata, directory })
  return { ...metadata, count, sources }
}

export async function runIOS({ out, assets, sha, stage, physical,
  appId = 'dev.domport.startup.r' + randomBytes(16).toString('hex'), onBatch }) {
  assert(isAbsolute(out) && isAbsolute(assets))
  assert.equal(typeof onBatch, 'function')
  applicationId(appId)
  const schedule = JSON.parse(readFileSync(join(assets, 'plan.json')))
  assert.deepEqual(schedule, plan({ sha, platform: 'ios', stage, physical }))
  if (physical) {
    const pin = inspectDevice('ios')
    if (!pin.available) throw new Unavailable(pin.reason)
  }
  mkdirSync(out, { recursive: true })
  const work = scratch()
  try {
    const built = build({ work, assets, appId, schedule, sha, physical })
    return await collect({ out, work, sha, schedule, onBatch, built, appId })
  } finally { remove(work) }
}
