import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runners } from '../../harness/evidence.mjs'

export const webMissing = [
  'WebKit child-process footprints require an external device collector',
  'WebKit process recycling is not observable from a nonpersistent website data store'
]
const integer = value => Number.isSafeInteger(value) && value > 0
function ns(text) {
  assert(typeof text === 'string' && /^[1-9][0-9]{0,19}$/.test(text), 'Expected a monotonic timestamp')
  return BigInt(text)
}

function identity(rows, metadata) {
  const { appId, sha, physical, stage, binary, archive } = metadata
  assert.equal(physical, true)
  assert.match(appId, /^dev\.domport\.[a-z0-9]+\.r[a-f0-9]{16,64}$/)
  assert.match(sha, /^[0-9a-f]{40}$/)
  assert.match(binary, /^[0-9a-f]{64}$/)
  assert.match(archive, /^[0-9a-f]{64}$/)
  const pid = rows[0]?.memory?.idle?.pid
  const cell = rows[0]?.trial.cell
  assert(integer(pid) && Number.isSafeInteger(cell) && cell >= 0)
  assert(rows.every(r => r.trial.cell === cell && r.sha === sha && r.memory?.idle?.pid === pid &&
    r.memory?.settled?.pid === pid))
  return { format: 1, appId, pid, cell, stage, sha, binary, archive, osBuild: runners.ios.physical.build }
}

// No trace recording, process enumeration or device settings are involved.
// The optional inputs are a scoped Xcode trace or its two XML table exports.
export function readFootprints({ directory, cell, rows, metadata }) {
  assert(isAbsolute(directory))
  const folder = join(directory, String(cell))
  if (!existsSync(folder) || rows.some(r => r.status !== 'PASS')) return null
  const run = identity(rows, metadata)
  assert.equal(run.cell, cell)
  const script = fileURLToPath(new URL('./instruments.py', import.meta.url))
  const result = spawnSync('python3', ['-I', script, folder, String(run.pid)],
    { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 << 20, timeout: 250000 })
  assert.equal(result.status, 0, 'Instruments import requires app-scoped Xcode tables with unambiguous task ownership')
  return { run, tables: JSON.parse(result.stdout) }
}

function series(tables, pid) {
  assert.deepEqual(Object.keys(tables).sort(), ['os-signpost','sysmon-process'])
  for (const table of Object.values(tables)) {
    assert.match(table.sha256, /^[a-f0-9]{64}$/)
    assert(Array.isArray(table.rows) && table.rows.length > 0)
  }
  const groups = []
  const roles = new Map()
  const retired = new Set()
  for (const row of tables['sysmon-process'].rows) {
    assert.equal(row.length, 6)
    const [time, task, owner, role, bytes, died] = row
    assert(integer(task) && Number.isSafeInteger(owner) && owner >= 0)
    assert(['app','WebContent','GPU','Networking'].includes(role))
    assert.equal(task === pid, role === 'app')
    if (task !== pid) assert.equal(owner, pid, 'Foreign WebKit process')
    assert(!retired.has(task) && (!roles.has(task) || roles.get(task) === role), 'Recycled process ID')
    roles.set(task, role)
    assert.equal(typeof died, 'boolean')
    if (died) {
      assert.notEqual(task, pid)
      assert.equal(bytes, 0)
      retired.add(task)
    } else assert(integer(bytes), 'Missing physical footprint')
    const at = ns(time)
    if (groups.at(-1)?.at !== at) {
      assert(!groups.length || groups.at(-1).at < at)
      groups.push({ at, tasks: new Map() })
    }
    const tasks = groups.at(-1).tasks
    assert(!tasks.has(task), 'Duplicate process counter')
    tasks.set(task, { task, role, bytes, died })
  }
  assert(groups.every(group => group.tasks.has(pid)), 'Incomplete application snapshot')
  return groups
}

function markers(rows, table, run) {
  assert.equal(table.rows.length, 2 * rows.length, 'Expected one signpost for each footprint edge')
  let ordinal = 0, previous = 0n, offset
  return rows.map(row => {
    const pair = {}
    for (const edge of ['idle','settled']) {
      const item = table.rows[ordinal++]
      const sample = row.memory[edge]
      const message = ['DP1', run.sha, row.trial.index, edge, run.pid, sample.time].join(' ')
      assert.deepEqual(item, [item[0], run.pid, message], 'Wrong trial, source or application signpost')
      const at = ns(item[0])
      assert(at > previous, 'Duplicate or reversed signpost')
      previous = at
      const before = ns(sample.markerStartNs), after = ns(sample.markerEndNs), stamp = ns(sample.time)
      assert(stamp <= before && before <= after && after - stamp <= 25_000_000n)
      if (edge === 'idle') assert(stamp > ns(row.prepare.end) && after <= ns(row.clock.entry))
      else assert(stamp >= ns(row.clock.settled) && after <= ns(row.memoryCaptureEnd))
      // Instruments uses offsets within a recording. The same boot clock
      // must fit every edge, within timer conversion and signpost overhead.
      const lower = before - at - 1_000_000n, upper = after - at + 1_000_000n
      offset = offset ? [lower > offset[0] ? lower : offset[0], upper < offset[1] ? upper : offset[1]] : [lower, upper]
      assert(offset[0] <= offset[1], 'Inconsistent device and signpost clocks')
      pair[edge] = { at, before, after, stamp }
    }
    return pair
  })
}

const alive = group => [...group.tasks.values()].filter(task => task.role !== 'app' && !task.died)

function window(snapshot, marker, row, idle) {
  if (!snapshot) return false
  const delta = snapshot.at - marker.at
  const from = marker.before + delta, to = marker.after + delta
  if (idle) {
    return from >= ns(row.prepare.end) && to <= marker.stamp && marker.stamp - from <= 500_000_000n
  }
  const deadline = ns(row.clock.body) + 5_000_000_000n
  return from >= deadline && to <= deadline + 500_000_000n && to <= ns(row.memoryCaptureEnd)
}

// Recompute from the raw selection on every review. The JS copies made by the
// collector never supply their own child list or their own qualified verdict.
export function attributeFootprints({ rows, source, metadata, seenWebContent = new Set() }) {
  const { run, tables } = source
  assert.deepEqual(run, identity(rows, metadata))
  const groups = series(tables, run.pid)
  const stamps = markers(rows, tables['os-signpost'], run)
  let cursor = 0
  function advance() {
    const group = groups[cursor++]
    for (const task of group.tasks.values()) {
      if (task.role === 'WebContent') seenWebContent.add(task.task)
    }
  }
  return rows.map((original, index) => {
    const row = structuredClone(original)
    const { idle, settled } = stamps[index]
    while (cursor < groups.length && groups[cursor].at < idle.at) advance()
    const baseline = groups[cursor - 1]
    const known = new Set(seenWebContent)
    while (cursor < groups.length && groups[cursor].at < settled.at) advance()
    const current = groups[cursor]
    if (current) advance()
    const web = row.trial.host === 'webview'
    const warm = row.trial.cache === 'warm-primed'
    const missing = reason => {
      row.memory.idle.complete = false
      row.memory.settled.complete = false
      row.unavailable.push(reason)
      return row
    }
    if (!window(baseline, idle, row, true) || !window(current, settled, row, false)) {
      return missing('Instruments did not observe the idle and five-second settled windows')
    }
    const before = alive(baseline)
    const after = alive(current)
    if (!web && (before.length || after.length)) return missing('Residual WebKit services in a non-WebKit trial')
    if (web) {
      const content = after.filter(task => task.role === 'WebContent')
      if (!content.length) return missing('No attributable WebContent task at settlement')
      if (!warm && (before.length || content.some(child => known.has(child.task)))) {
        return missing('Cold WebKit isolation not observed')
      }
      if (warm && !row.primed?.complete) return missing('Warm WebKit profile was not primed')
    }
    for (const [edge, group, active] of [['idle',baseline,before],['settled',current,after]]) {
      const sample = row.memory[edge]
      assert.deepEqual(sample.children, [])
      assert.equal(sample.complete, !web && sample.self !== null)
      sample.children = active.map(task => task.bytes)
      sample.complete = integer(sample.self)
      sample.instruments = { time: String(group.at), app: group.tasks.get(run.pid).bytes,
        tasks: active.map(task => [task.task, task.role]) }
    }
    if (web && row.memory.idle.complete && row.memory.settled.complete) {
      row.unavailable = row.unavailable.filter(reason => !webMissing.includes(reason))
    }
    return row
  })
}
