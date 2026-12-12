import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { runArgs } from '../../../scripts/ci/lanes.mjs'
import { artifact, fixtures, matrix, validateMatrix } from '../../harness/evidence.mjs'
import { compare as render } from '../render/verify.mjs'
import { commonBundle, compare as extensions } from '../extensions/audit.mjs'
import { assemble } from './matrix.mjs'
import { checked, read, ref, stageTimes, stepRecord } from './receipts.mjs'
import { verifyRemotePair } from './remote.mjs'
import { checkout, direct, steps } from './schedule.mjs'

export function verifyExecution(out, summary, expected) {
  const { platform } = expected
  for (const key of ['stage', 'sha', 'tree', 'platform', 'head', 'base']) assert.equal(summary[key], expected[key], key)
  assert.equal(summary.mode, 'matrix')
  assert.equal(summary.gate, true)
  assert.equal(summary.status, 'PASS')
  assert.equal(summary.bundleSha256, fixtures['render.js'])
  assert.deepEqual(summary.unexecuted, [])
  assert.equal(summary.trace, 'events.jsonl')
  const ids = steps(platform)
  assert.deepEqual(summary.steps.map(row => row.id), ids)
  const lines = artifact(out, 'events.jsonl').toString().trimEnd().split('\n').map(row => JSON.parse(row))
  const actual = lines.map(({ type, id }) => id ? type + ' ' + id : type)
  assert.deepEqual(actual, ['start', ...ids.flatMap(id => ['step-start ' + id, 'step-end ' + id]), 'end'])
  assert.equal(lines.at(-1).status, 'PASS')
  stageTimes(out, summary)

  const commands = new Map()
  for (const [index, row] of summary.steps.entries()) {
    assert.equal(row.required, true)
    assert.equal(row.host, lines[1 + index * 2].host)
    const record = stepRecord(out, summary, row.id)
    const log = artifact(out, row.evidence).toString()
    for (const command of record.commands) assert(log.includes('$ ' + command.join(' ') + '\n'), row.id)
    commands.set(row.id, record.commands)
  }
  const value = id => summary.steps.find(row => row.id === id)
  assert.deepEqual(commands.get('toolchain'), [['pnpm', 'install', '--frozen-lockfile']])
  assert.deepEqual(value('generation').details, { repeated: 2, diff: 'clean' })
  const cycle = [['node', 'contracts/codegen/main.mjs', 'all', '--check'],
    ['node', 'examples/web/build.mjs', '--check']]
  assert.deepEqual(commands.get('generation'), [...cycle, ...cycle])
  const workspace = commands.get('workspace').map(command => command.join(' '))
  assert(workspace.includes('cargo test --workspace --locked'))
  assert(workspace.includes('cargo test --workspace --all-features --locked'))
  assert(workspace.includes('cargo clippy --locked --workspace --all-targets --all-features -- -D warnings'))
  const original = summary.invocation[summary.invocation.indexOf('--out') + 1]
  assert.match(summary.invocation[0], /\/tests\/e2e\/full\/run\.mjs$/)
  assert.deepEqual(summary.invocation.slice(1), runArgs('', summary, original).slice(2))
  for (const task of direct(platform)) {
    const { id, scope, entry } = task
    const suite = value(id)
    if (id === 'P04' || id === 'P05') {
      assert.equal(suite.host, 'contract-' + platform)
      assert.deepEqual(commands.get(id)[0], [entry, join(original, id)])
      continue
    }
    const target = scope === 'shared' ? 'shared' : platform
    assert.equal(suite.host, target)
    assert(commands.get(id).length, 'Empty command list ' + id)
    if (!entry.startsWith('@')) {
      assert.deepEqual(commands.get(id), [runArgs(entry, { ...summary, platform: target }, join(original, id))])
      assert.equal(suite.details.result, id + '/result.json')
    }
  }
  const pointer = value('remote').details.index
  assert.deepEqual(pointer, ref(out, 'remote-checks.json'))
  checked(out, pointer)
  assert.equal(value('interaction').details.proof, 'interaction/proof.json')
  for (const id of ['wpt', 'test262', 'O06', 'scenes', 'counters'])
    assert.equal(value(id).details.result, id + '/result.json')
}

export async function reviewPair(locations, expected) {
  const roots = {}
  for (const platform of matrix.platforms) {
    const key = { ...expected, platform }
    assert.equal(checkout(key, false), expected.tree)
    const out = roots[platform] = resolve(locations[platform], 'execution')
    const summary = read(out, 'run.json')
    verifyExecution(out, summary, key)
    const report = read(out, 'result.json')
    validateMatrix(out, report, key)
    const derived = await assemble({ out, summary, review: true })
    assert.deepEqual(JSON.parse(JSON.stringify(derived)), report, platform + ' evidence changed')
  }
  const paired = id => Object.fromEntries(matrix.platforms.map(platform => [platform, join(roots[platform], id)]))
  const p14 = paired('P14')
  const result = render(p14.ios, p14.android, expected.sha)
  assert.equal(result.status, 'PASS')
  assert(result.results.every(row => !row.smoke && row.stage === expected.stage))
  const app = await commonBundle()
  assert.equal(extensions(paired('P15'), expected.sha, app).status, 'PASS')
  const websites = await verifyRemotePair({ ...roots, stage: expected.stage, sha: expected.sha })
  assert.equal(websites.status, 'PASS')
  for (const path of ['checks/hostTools/cli.json', 'checks/web/frameworks.json'])
    assert.deepEqual(read(roots.ios, path), read(roots.android, path), 'Cross-platform disagreement in ' + path)
}
