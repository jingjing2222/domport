import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { archiveIOSSources, verifyIOSRows } from '../../bench-startup/ios/evidence.mjs'
import { attributeFootprints, readFootprints, webMissing } from './instruments.mjs'

const sha = 'b'.repeat(40)
const metadata = {
  binary: 'a'.repeat(64), archive: 'c'.repeat(64), appId: 'dev.domport.startup.r' + 'd'.repeat(16),
  sha, physical: true, stage: 'w13', architecture: 'arm64', configuration: 'Release', cells: 1
}
const trial = { index: 0, cell: 0, host: 'webview', version: 1, cache: 'cold-reset' }
const schedule = { trials: [trial], sha, physical: true, stage: 'w13', platform: 'ios' }

function fixture(t, change = x => x) {
  const out = mkdtempSync(join(tmpdir(), 'test-footprints-'))
  t.after(() => rmSync(out, { force: true, recursive: true }))
  mkdirSync(join(out, '0'))
  mkdirSync(join(out, 'ios'))
  const ms = value => String(Math.round(value * 1e6))
  const sample = time => ({ time: ms(time), markerStartNs: ms(time + 1), markerEndNs: ms(time + 2),
    self: 65536, pid: 41, children: [], complete: false })
  const shot = (width, color, at) => ({ width, color, height: 48, edge: [color, '#ffffff'],
    bottom: [color, '#ffffff'], latestNs: ms(at), earliestNs: ms(at-40), sampleStartNs: ms(at-11), samples: 1 })
  const rows = [{
    trial, status: 'PASS', sha, prepare: { end: ms(11100) }, memoryCaptureEnd: ms(18501),
    memory: { metric: 'phys_footprint', idle: sample(12000), settled: sample(18000) },
    unavailable: [...webMissing, 'Unrelated limitation'],
    display: { method: 'XCUIApplication.screenshot', quantized: true, before: shot(240, '#0066ff', 13000),
      after: shot(190, '#ffaa00', 13400) },
    clock: { entry: ms(12005), body: ms(13000), input: ms(13300), inputDispatch: ms(13301),
      response: ms(13400), settled: ms(18000), periods: Array(5).fill(ms(16.667)) },
    contacts: [{ phase: 0, hardwareNs: ms(13200), time: ms(13201) },
      { phase: 3, hardwareNs: ms(13300), time: ms(13301) }],
    timebase: { startNs: ms(12010), endNs: ms(12010.1), displayNs: ms(12009),
      mediaNs: ms(12010), uptimeNs: ms(12010) },
    server: { index: 0 }, lostInput: 0
  }]
  function table(name, columns, values) {
    const schema = '<schema name="' + name + '">' + columns.map(c =>
      '<col><mnemonic>' + c + '</mnemonic></col>').join('') + '</schema>'
    const xml = '<trace-query-result><node target-pid="41">' + schema + values.map(cells => '<row>' +
      cells.map(value => String(value).startsWith('<') ? value : '<value>' + value + '</value>').join('') +
      '</row>').join('') + '</node></trace-query-result>'
    writeFileSync(join(out, '0', name + '.xml'), change(xml))
  }
  const app = '<process id="1" fmt="DomportPlayground (41)"><pid>41</pid></process>'
  const same = '<process ref="1"/>'
  table('sysmon-process', ['time','process','pid','responsible-pid','memory-physical-footprint','recently-died'],
    [[ms(1900), app, 41, 41, 65000, 0], [ms(8110), same, 41, 41, 66000, 0],
      [ms(8110), '<process fmt="com.apple.WebKit.WebContent (42)"/>', 42, 41, 99999, 0],
      [ms(8110), '<process fmt="com.apple.WebKit.Networking (43)"/>', 43, 41, 11111, 0],
      [ms(8110), '<process fmt="com.apple.WebKit.GPU (44)"/>', 44, 41, 22222, 0]])
  table('os-signpost', ['time','process','subsystem','category','name','message'], [
    [ms(2001), app, 'dev.domport.startup', 'Footprint', 'DomportMemory', 'DP1 ' + sha + ' 0 idle 41 ' + ms(12000)],
    [ms(8001), same, 'dev.domport.startup', 'Footprint', 'DomportMemory', 'DP1 ' + sha + ' 0 settled 41 ' + ms(18000)]])
  writeFileSync(join(out, 'ios/build.json'), JSON.stringify(metadata))
  writeFileSync(join(out, 'ios/cell-0.json'), JSON.stringify(rows))
  return { out, rows, metadata, schedule, directory: out, cell: 0 }
}

test('app-scoped Xcode tables preserve all three WebKit roles and raw samples', t => {
  const data = fixture(t)
  const source = readFootprints(data)
  const [row] = attributeFootprints({ ...data, source })
  assert.equal(row.memory.idle.complete, true)
  assert.deepEqual(row.memory.idle.children, [])
  assert.deepEqual(row.memory.settled.children, [99999,11111,22222])
  assert.equal(row.memory.settled.self, 65536)
  assert.deepEqual(row.unavailable, ['Unrelated limitation'])
  assert.equal(data.rows[0].memory.settled.complete, false)
  assert.deepEqual(data.rows[0].unavailable, [...webMissing, 'Unrelated limitation'])
})

test('broad, malformed, foreign or ambiguous Instruments exports are rejected', t => {
  for (const change of [
    x => x.replace('target-pid="41"', 'target-pid="ALL"'),
    x => x.replace('WebKit.GPU', 'AnotherApp'),
    x => x.replace('<value>44</value><value>41</value>', '<value>44</value><value>777</value>'),
    x => x.replace('<process ref="1"/>', '<process ref="100"/>'),
    x => x.replace('memory-physical-footprint', 'memory-resident'),
    x => '<!DOCTYPE test>' + x
  ]) assert.throws(() => readFootprints(fixture(t, change)), /app-scoped/)
})

test('foreign clock, reused signposts and changed build identities cannot qualify', t => {
  const data = fixture(t)
  const good = readFootprints(data)
  for (const change of [
    s => { s.tables['os-signpost'].rows[1][0] = '8110000000' },
    s => { s.tables['os-signpost'].rows.pop() },
    s => { s.tables['os-signpost'].rows[0][2] = s.tables['os-signpost'].rows[1][2] },
    s => { s.tables['sysmon-process'].rows[2][2] = 5 },
    s => { s.tables['sysmon-process'].rows.push(s.tables['sysmon-process'].rows.at(-1)) },
    s => { s.run.binary = '0'.repeat(64) }
  ]) {
    const source = structuredClone(good)
    change(source)
    assert.throws(() => attributeFootprints({ ...data, source }))
  }
})

test('a recycled cold task, late sample or absent web process stays unqualified', t => {
  const data = fixture(t)
  const source = readFootprints(data)
  const previous = attributeFootprints({ ...data, source, seenWebContent: new Set([42]) })
  assert.equal(previous[0].memory.settled.complete, false)
  for (const edit of [
    r => { r.splice(2,1) }, r => { for (const row of r.slice(1)) row[0] = '8502000000' },
    r => { r[0][0] = '1000000000' }
  ]) {
    const changed = structuredClone(source)
    edit(changed.tables['sysmon-process'].rows)
    const [row] = attributeFootprints({ ...data, source: changed })
    assert.equal(row.memory.settled.complete, false)
    assert(row.unavailable.includes(webMissing[0]))
  }
})

test('archive replay rejects substitutions in either copy and recomputes all child bytes', t => {
  const data = fixture(t)
  const ios = archiveIOSSources(data)
  const record = { build: metadata, ios }
  const verify = () => verifyIOSRows({ ...data, record })
  assert.deepEqual(verify()[0].memory.settled.children, [99999,11111,22222])
  data.rows[0].memory.settled.children = [1]
  assert.throws(verify, /copied sample/)
  data.rows[0].memory.settled.children = []
  writeFileSync(join(data.out, 'ios/instruments-0.json'), '{}')
  assert.throws(verify, /Mismatched iOS source/)
  writeFileSync(join(data.out, 'ios/cell-0.json'), '[]')
  assert.throws(verify, /Mismatched iOS source/)
})

test('unavailable Instruments input leaves WebKit visibly unmeasured', t => {
  const data = fixture(t)
  const ios = archiveIOSSources({ ...data, directory: join(data.out,'none') })
  const [row] = verifyIOSRows({ ...data, record: { build: metadata, ios } })
  assert.deepEqual(row, data.rows[0])
  assert.equal(row.memory.settled.complete, false)
})
