import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse } from '../../scripts/ci/run.mjs'
import { pendingMatrix, runArgs, tasks } from '../../scripts/ci/lanes.mjs'
import { artifact, digest, fixtures, matrix, runners, validateMatrix, validateProof } from '../harness/evidence.mjs'
import { inventory } from '../harness/capture.mjs'
import { git, Recorder, scrub } from '../harness/log.mjs'
import { withHttpServer } from '../harness/services.mjs'

const sha = '1'.repeat(40)
const base = '2'.repeat(40)
const head = '3'.repeat(40)
const checked = { sha, stage: 'candidate', platform: 'ios', base, head }
const args = ['--out', '/tmp/domport-qa-contract', '--sha', sha, '--platform', 'ios']
const entry = 'tests/e2e/full/run.mjs'
const scratch = t => {
  const path = mkdtempSync(join(tmpdir(), 'domport-qa-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('all 44 work orders have a fixed check and the final gate reaches all 43 prerequisites', () => {
  const ids = Object.entries({ P: 17, W: 13, S: 8, O: 6 }).flatMap(([family, count]) =>
    Array.from({ length: count }, (_, i) =>
      family + String(i + (family === 'P' ? 0 : 1)).padStart(2, '0')))
  assert.deepEqual(tasks.map(t => t.id).sort(), ids.sort())
  assert.equal(new Set(tasks.map(t => t.branch)).size, 44)
  const index = new Map(tasks.map(t => [t.id, t]))
  for (const task of tasks) {
    assert.match(task.entry, /^(?:@[a-z]+|[A-Za-z0-9/-]+\/(?:run\.mjs|test-replay\.sh))$/)
    assert.ok(['ios', 'android', 'both', 'shared', 'full'].includes(task.scope))
    for (const id of [...task.start, ...task.requires]) assert.ok(index.has(id))
  }
  function dependencies(id, trail = new Set()) {
    assert.ok(!trail.has(id), 'Dependency cycle at ' + id)
    const next = new Set([...trail, id])
    return index.get(id).requires.flatMap(parent => [parent, ...dependencies(parent, next)])
  }
  assert.deepEqual([...new Set(dependencies('P16'))].sort(), ids.filter(id => id !== 'P16'))
  assert.equal(index.get('W13').entry, entry)
  assert.equal(index.get('P16').entry, entry)
})

test('CI uses fixed status names, read-only jobs and immutable actions', () => {
  for (const [file, name] of [['fast', 'fast'], ['integration', 'integration / '], ['acceptance', 'acceptance']]) {
    const body = readFileSync('.github/workflows/domport-' + file + '.yml', 'utf8')
    assert.ok(body.includes('name: domport / ' + name))
    assert.match(body, /permissions:\n  contents: read/)
    assert.doesNotMatch(body, /(?:pull_request_target|self-hosted|secrets\.|: write)/)
    for (const action of body.matchAll(/uses: (\S+)/g)) assert.match(action[1], /@[a-f0-9]{40}$/)
    if (file === 'fast') assert.ok(body.includes('ref: $' + '{{ github.event.pull_request.head.sha }}'))
  }
})

test('W13 and both P16 invocations preserve exact stage, platform, SHA and parents', () => {
  const w13 = parse(['task', '--id', 'W13', ...args])
  assert.deepEqual(runArgs(entry, w13, '/tmp/run'),
    ['node', entry, '--stage', 'w13', '--platform', 'ios', '--sha', sha, '--out', '/tmp/run'])
  const candidate = parse(['task', '--id', 'P16', '--stage', 'candidate', '--base', base, '--head', head, ...args])
  assert.deepEqual(runArgs(entry, candidate, '/tmp/run').slice(-4), ['--base', base, '--head', head])
  const main = parse(['task', '--id', 'P16', '--stage', 'main', ...args])
  assert.deepEqual(runArgs(entry, main, '/tmp/run'),
    ['node', entry, '--stage', 'main', '--platform', 'ios', '--sha', sha, '--out', '/tmp/run'])
  for (const invalid of [
    ['task', '--id', 'P16', '--stage', 'w13', ...args],
    ['task', '--id', 'W13', '--stage', 'main', ...args],
    ['full', '--stage', 'candidate', ...args],
    ['full', '--stage', 'main', ...args.slice(0, 2), '--platform', 'ios'],
    ['full', '--stage', 'main', '--base', base, ...args],
    ['full', ...args],
    ['task', '--id', 'P05', ...args],
    ['task', '--id', 'P14', ...args.slice(0, 4)],
    ['task', '--id', 'O07', ...args],
    ['integration', '--out', 'relative', '--platform', 'ios']
  ]) assert.throws(() => parse(invalid))
})

test('missing runs preserve all check, WordPress case and live/replay slots', t => {
  const directory = scratch(t)
  const expect = pendingMatrix(checked, 'BLOCKED', 'unavailable')
  assert.equal(Object.keys(expect.checks).length, 13)
  assert.equal(Object.keys(expect.checks.wordpress.cases).length, 6)
  assert.equal(matrix.criteria.length, 108)
  assert.deepEqual(new Set(matrix.criteria.map(row => row.check)), new Set(matrix.checks))
  for (const site of Object.values(expect.checks.wordpress.cases)) {
    assert.deepEqual(Object.keys(site.modes), ['live', 'replay'])
    for (const mode of Object.values(site.modes)) assert.equal(mode.status, 'BLOCKED')
  }
  assert.notEqual(expect.checks.startup, expect.checks.ota)
  assert.throws(() => validateMatrix(directory, expect, checked), /did not pass/)
  assert.throws(() => validateMatrix(directory, expect, { ...checked, stage: 'main' }), /stage/)
  assert.throws(() => validateMatrix(directory, expect, { ...checked, base: head }), /base/)
  assert.throws(() => validateMatrix(directory, expect, { ...checked, platform: 'android' }), /platform/)
  expect.checks.build.status = 'PASS'
  assert.throws(() => validateMatrix(directory, expect, checked), /ENOENT/)
  delete expect.checks.ota
  assert.throws(() => validateMatrix(directory, expect, checked), /inventory/)
  const result = spawnSync(process.execPath, ['scripts/ci/gate.mjs', '--stage', 'main',
    '--sha', git('rev-parse', 'HEAD'), '--ios', directory, '--android', directory])
  assert.equal(result.status, 1)
})

// Temporary schema samples exercise the verifier only. These are never installed
// or exported and cannot populate a real full runner's execution directory.
function sample(directory) {
  const store = (path, body) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    writeFileSync(join(directory, path), bytes)
    return { path, sha256: digest(bytes) }
  }
  const pin = runners.ios.simulator
  const expected = { ...checked, check: 'render' }
  const identity = { sha, engine: 'domport', runner: 'schema-test', device: pin.model,
    osBuild: pin.build, adapter: 'uikit' }
  const events = [
    ['execution-start', {}],
    ['render-read', { width: 300, synchronous: true }],
    ['render-first', { width: 300, batches: 1, creations: 1, nativeObject: 'test-1' }],
    ['render-tap', { source: 'native', deliveries: 1 }],
    ['render-update', { width: 200, creations: 0, nativeObject: 'test-1' }],
    ['render-idle', { batches: 0 }],
    ['execution-complete', { exit: 0 }]
  ].map(([type, data], index) => ({ ...identity, type, data, sequence: index + 1,
    bundleSha256: fixtures['render.js'], origin: 'fixture', surfaceId: '1', generation: '2',
    elementId: '9', requestId: null, monotonicNs: String(10 + index) }))
  const proof = {
    ...expected, ...identity, physical: false, host: 'runtime', executed: true, exit: 0,
    command: 'schema test', failed: 0, skipped: 0, flaky: 0, timedOut: 0, fallback: false,
    input: store('input.js', readFileSync('contracts/fixtures/render.js')),
    log: store('output.log', Buffer.from('schema test only')),
    hierarchy: store('views.json', [{ class: 'UIView' }]),
    screenshot: store('screen.png', Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64')),
    criteria: Object.fromEntries(matrix.criteria.filter(t => t.check === 'render').map(({ id }) =>
      [id, store(id + '.json', { id, sha, assertions: 1, status: 'PASS', observations: [3, 4, 5] })]))
  }
  return { proof, events, expected, store,
    validate() { return validateProof(directory, { ...proof, trace: store('trace.json', events) }, expected) } }
}

test('valid sample binds the actual fixture bytes, two widths, native tap, identity and idle frame', t => {
  assert.equal(sample(scratch(t)).validate(), fixtures['render.js'])
})

test('rejects duplicate creations, fake hosts, changed hashes, stale and failed executions', t => {
  const dir = scratch(t)
  const invalid = [
    ({ events }) => { events[2].data.creations = 2 },
    ({ events }) => { events[4].data.creations = 1 },
    ({ events }) => { events[4].data.nativeObject = 'test-2' },
    ({ events }) => { events[5].data.batches = 1 },
    ({ events }) => { events[1].data.synchronous = false },
    ({ events }) => { events[3].data.source = 'script' },
    ({ events }) => { events[3].data.deliveries = 2 },
    ({ events }) => { events[3].elementId = '10' },
    ({ events }) => { events[2].generation = '3' },
    ({ events }) => { events[1].sequence = 1 },
    ({ events }) => { events[4].monotonicNs = '1' },
    ({ events }) => { events.pop() },
    ({ events }) => { events.at(-1).data.exit = 1 },
    ({ events }) => { events[3].engine = 'webview' },
    ({ events }) => { events[3].data.provisional = true },
    ({ events }) => { events[0].bundleSha256 = digest('other') },
    ({ events }) => { events[1].sha = base },
    ({ proof }) => { proof.sha = head },
    ({ proof }) => { proof.engine = 'contract' },
    ({ proof }) => { proof.host = 'mock' },
    ({ proof }) => { proof.adapter = 'android-view' },
    ({ proof }) => { proof.device = 'unsupported' },
    ({ proof }) => { proof.physical = true },
    ({ proof }) => { proof.input.sha256 = digest('other') },
    ({ proof }) => { proof.executed = false },
    ({ proof }) => { proof.fallback = true },
    ({ proof }) => { proof.flaky = 1 },
    ({ proof }) => { proof.skipped = 1 },
    ({ proof }) => { proof.timedOut = 1 },
    ({ proof }) => { delete proof.criteria['render.fixed-tap'] },
    ({ proof, store }) => { proof.hierarchy = store('fallback.json', ['WKWebView']) },
    ({ proof, store }) => { proof.screenshot = store('empty.png', 'screenshot') },
    ({ proof, store }) => { proof.criteria['render.fixed-tap'] = store('invalid.json',
      { id: 'render.fixed-tap', sha, status: 'PASS', assertions: 1, observations: [1] }) },
    ({ proof, events, store }) => {
      proof.input = store('wrong-input.js', Buffer.from('other'))
      for (const event of events) event.bundleSha256 = proof.input.sha256
    }
  ]
  for (const mutate of invalid) {
    const row = sample(dir)
    mutate(row)
    assert.throws(() => row.validate(), 'Verifier accepted ' + String(mutate))
  }
})

test('evidence cannot escape the run or be silently overwritten', t => {
  const dir = scratch(t)
  const out = join(dir, 'run')
  const run = new Recorder({ mode: 'test', sha, out })
  assert.throws(() => new Recorder({ mode: 'test', sha, out }), /EEXIST/)
  const before = inventory(out)
  writeFileSync(join(out, 'new.log'), 'extra')
  assert.notDeepEqual(inventory(out), before)
  writeFileSync(join(dir, 'other'), 'not from this run')
  symlinkSync(join(dir, 'other'), join(out, 'link'))
  assert.throws(() => inventory(out), /links/)
  assert.throws(() => artifact(out, 'link'), /outside/)
  assert.throws(() => artifact(out, '../other'), /outside/)
  assert.throws(() => artifact(out, join(dir, 'other')), /absolute/)
  writeFileSync(join(out, 'empty'), '')
  assert.throws(() => artifact(out, 'empty'), /empty/)
  run.unavailable('P14', 'not installed', 'NOT RUN', true)
  assert.equal(run.finish(), 2)
  assert.deepEqual(JSON.parse(artifact(out, 'run.json')).unexecuted, ['P14'])
})

test('logs scrub secrets, record child failures and reject empty check collections', async t => {
  const dir = scratch(t)
  const blank = new Recorder({ mode: 'test', sha, out: join(dir, 'empty') })
  assert.equal(blank.finish(), 2)
  const run = new Recorder({ mode: 'test', sha, out: join(dir, 'failed') })
  const sentinel = 'fixture-only-secret'
  for (const original of ['Authorization: Bearer ', 'cookie: ', 'X-WP-Nonce: ', 'password=', 'token=']) {
    assert.ok(!scrub(original + sentinel).includes(sentinel))
  }
  await run.step('failed', 'test', ({ exec }) =>
    exec([process.execPath, '-e', 'console.log("token=" + process.env.SENTINEL);process.exit(9)'],
      { env: { SENTINEL: sentinel } }))
  assert.equal(run.finish(), 1)
  assert.equal(run.summary.steps[0].exit, 9)
  assert.ok(!artifact(run.out, 'failed.log').toString().includes(sentinel))
})

test('HTTP fixture server releases the listener even if the case throws', async () => {
  let address
  await assert.rejects(withHttpServer((_, res) => res.end('ok'), async url => {
    address = url
    assert.equal(await (await fetch(url)).text(), 'ok')
    throw new Error('deliberate case failure')
  }), /deliberate case failure/)
  await assert.rejects(fetch(address))
})

test('a wrong checkout blocks the full command before any suite or installation', t => {
  const out = join(scratch(t), 'cli')
  const result = spawnSync(process.execPath, ['scripts/ci/run.mjs', 'full', '--stage', 'main',
    '--platform', 'ios', '--sha', sha, '--out', out], { env: { ...process.env, GITHUB_STEP_SUMMARY: undefined } })
  assert.equal(result.status, 1)
  const run = JSON.parse(artifact(out, 'run.json'))
  assert.equal(run.status, 'FAIL')
  assert.deepEqual(run.steps.map(s => s.id), ['checkout'])
  assert.match(run.steps[0].reason, /checkout/)
  const checks = JSON.parse(artifact(out, 'matrix.json')).checks
  for (const name of matrix.checks) assert.equal(checks[name].status, 'NOT RUN')
})

test('a merge group keeps its immutable PR head even after integration advances', t => {
  const cwd = scratch(t)
  const run = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid',
      ...args], { cwd, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  run('init', '-q')
  const tree = run('write-tree')
  const commit = (title, ...parents) =>
    run('commit-tree', tree, '-m', title, ...parents.flatMap(id => ['-p', id]))
  const main = commit('main')
  const initial = commit('integration', main)
  const queued = commit('queued', main, initial)
  const later = commit('later', initial)
  const resolve = (sha, base) => spawnSync(join(process.cwd(), 'scripts/ci/queued-head.sh'),
    [sha, base], { cwd, encoding: 'utf8' })
  run('update-ref', 'refs/heads/integration/domport', later)
  const result = resolve(queued, main)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), initial)
  for (const [sha, base] of [[queued, initial], [initial, main],
    [commit('ambiguous', main, initial, later), main], ['HEAD', main]]) {
    assert.notEqual(resolve(sha, base).status, 0)
  }
  const workflow = readFileSync('.github/workflows/domport-acceptance.yml', 'utf8')
  assert.match(workflow, /scripts\/ci\/queued-head\.sh "\$SHA" "\$BASE"/)
  assert.doesNotMatch(workflow, /ls-remote.*refs\/heads\/integration\/domport/)
})
