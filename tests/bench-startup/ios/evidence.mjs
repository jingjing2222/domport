import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applicationId } from '../../e2e/full/devices/identity.mjs'
import { artifact, digest } from '../../harness/evidence.mjs'
import { attributeFootprints, readFootprints } from '../../performance/ios/instruments.mjs'
import { cells } from '../plan.mjs'

export function checkClock(row) {
  const { startNs, endNs, mediaNs, uptimeNs, displayNs } = row.timebase
  const [start, end, media, uptime, display] = [startNs, endNs, mediaNs, uptimeNs, displayNs].map(BigInt)
  assert(end >= start && start >= BigInt(row.clock.entry))
  const tolerance = 1_000_000n
  for (const t of [media, uptime]) {
    assert(t >= start - tolerance && t <= end + tolerance, 'Incompatible monotonic uptime clock')
  }
  assert(display <= end + tolerance && display > start - 2_000_000_000n, 'Display is on a different clock')
  const [down, up] = row.contacts
  assert.equal(row.contacts.length, 2)
  assert.equal(down.phase, 0)
  assert.equal(up.phase, 3)
  assert.equal(row.clock.input, up.hardwareNs)
  assert.equal(row.clock.inputDispatch, up.time)
  assert(BigInt(down.hardwareNs) > BigInt(row.clock.body) && BigInt(down.hardwareNs) < BigInt(up.hardwareNs))
  for (const contact of row.contacts) {
    const delay = BigInt(contact.time) - BigInt(contact.hardwareNs)
    assert(delay >= 0n && delay < 2_000_000_000n, 'Incompatible input clock')
  }
  assert(BigInt(up.time) < BigInt(row.clock.response))
}

export function checkRows(rows, expected, sha, partial = false) {
  assert(Array.isArray(rows) && rows.length > 0)
  if (partial) assert(rows.length <= expected.length)
  else assert.equal(rows.length, expected.length)
  for (const [i, row] of rows.entries()) {
    assert.deepEqual(row.trial, expected[i], 'Missing or reordered iOS startup trial')
    assert.equal(row.sha, sha)
    assert(['PASS','FAIL'].includes(row.status))
    if (row.status === 'FAIL') {
      assert(typeof row.reason === 'string' && row.reason.length > 0)
      continue
    }
    assert.equal(row.display.method, 'XCUIApplication.screenshot')
    assert.equal(row.display.quantized, true)
    const ns = value => {
      assert(typeof value === 'string' && /^[1-9][0-9]*$/.test(value))
      return BigInt(value)
    }
    const { entry, body, input, response, settled, periods } = row.clock
    const times = [entry, body, input, response, settled].map(ns)
    assert(times.every((t, i) => !i || t > times[i - 1]))
    assert(times[4] - times[1] >= 5_000_000_000n)
    assert(Array.isArray(periods) && periods.length >= 5)
    for (const period of periods) ns(period)
    for (const [key, start, latest, color, delta] of [
      ['before',entry,body,'#0066ff',0], ['after',input,response,'#ffaa00',50]
    ]) {
      const shot = row.display[key]
      assert.equal(shot.width, 260 - row.trial.version * 20 - delta)
      assert.equal(shot.height, 48)
      assert.equal(shot.color, color)
      assert.deepEqual(shot.edge, [color, '#ffffff'])
      assert.deepEqual(shot.bottom, [color, '#ffffff'])
      assert.equal(shot.latestNs, latest)
      assert(ns(start) <= ns(shot.earliestNs) && ns(shot.earliestNs) <= ns(shot.sampleStartNs) &&
        ns(shot.sampleStartNs) < ns(latest))
      assert(Number.isSafeInteger(shot.samples) && shot.samples > 0)
    }
    checkClock(row)
    assert.equal(row.memory.metric, 'phys_footprint')
    if (expected[i].host === 'webview') {
      assert(!row.memory.idle.complete && !row.memory.settled.complete)
      assert(row.unavailable.some(text => text.includes('child-process')))
    }
    assert.equal(row.server.index, row.trial.index)
    assert.equal(row.lostInput, 0)
  }
}

const ref = (root, path) => ({ path, sha256: digest(artifact(root, path)) })
function persist(root, path, data) {
  writeFileSync(join(root, path), JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
  return ref(root, path)
}
function original(root, path, source) {
  const bytes = artifact(root, path)
  assert.deepEqual(source, { path, sha256: digest(bytes) }, 'Mismatched iOS source ' + path)
  return JSON.parse(bytes)
}

// Keep byte-for-byte native files independent of the sample copies made by the
// platform-neutral collector. Never let an imported trace overwrite either.
export function archiveIOSSources({ out, schedule, metadata, directory = process.env.DOMPORT_IOS_INSTRUMENTS_DIR }) {
  const sources = { version: 1, build: ref(out, 'ios/build.json'), cells: [] }
  const selected = schedule.physical && directory
  for (const [cell] of cells(schedule).entries()) {
    const raw = ref(out, 'ios/cell-' + cell + '.json')
    let instruments = null
    if (selected) {
      const rows = JSON.parse(artifact(out, raw.path))
      const captured = readFootprints({ directory, cell, rows, metadata })
      if (captured) instruments = persist(out, 'ios/instruments-' + cell + '.json', captured)
    }
    sources.cells.push({ raw, instruments })
  }
  return persist(out, 'ios/sources.json', sources)
}

export function verifyIOSRows({ out, schedule, record, rows }) {
  const { sha, stage, physical, platform } = schedule
  assert.equal(platform, 'ios')
  const sources = original(out, 'ios/sources.json', record.ios)
  assert.equal(sources.version, 1)
  const metadata = original(out, 'ios/build.json', sources.build)
  const { binary, archive } = record.build
  const groups = cells(schedule)
  assert.deepEqual(metadata, { binary, archive, sha, physical, stage, appId: applicationId(metadata.appId),
    architecture: 'arm64', configuration: 'Release', cells: groups.length })
  assert.equal(sources.cells.length, groups.length)
  assert.equal(rows.length, schedule.trials.length)
  const verified = []
  const seenWebContent = new Set()
  let pid
  for (const [cell, expected] of groups.entries()) {
    const { raw, instruments } = sources.cells[cell]
    const native = original(out, 'ios/cell-' + cell + '.json', raw)
    checkRows(native, expected, sha)
    assert.deepEqual(rows.slice(verified.length, verified.length + native.length), native,
      'A copied sample differs from its iOS capture')
    for (const row of native) {
      if (row.status !== 'PASS') continue
      pid ??= row.memory.idle.pid
      assert(Number.isSafeInteger(pid) && pid > 0)
      for (const edge of ['idle','settled']) {
        const sample = row.memory[edge]
        assert.equal(sample.pid, pid, 'App restarted between samples')
        assert.deepEqual(sample.children, [], 'Native rows cannot claim remote task footprints')
        assert.equal(sample.complete, row.trial.host !== 'webview' && sample.self !== null)
      }
    }
    if (instruments === null) verified.push(...native)
    else {
      assert(physical, 'Cannot qualify a simulator run with physical traces')
      const source = original(out, 'ios/instruments-' + cell + '.json', instruments)
      verified.push(...attributeFootprints({ rows: native, source, metadata, seenWebContent }))
    }
  }
  return verified
}
