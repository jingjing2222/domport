import assert from 'node:assert/strict'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { artifact, digest, fixtures, matrix, validateMatrix } from './evidence.mjs'

// The optional sanitized checkout is data. No code or commands from it run here.
export function inventory(root) {
  const files = []
  function collect(directory, prefix) {
    assert.ok(lstatSync(directory).isDirectory(), 'Capture must be an ordinary directory')
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const relative = prefix + name
      assert.ok(!/[\u0000-\u001f\\]/.test(name), 'Invalid file name')
      const stat = lstatSync(path)
      if (stat.isDirectory()) {
        collect(path, relative + '/')
      } else {
        assert.ok(stat.isFile(), 'No links or special files in captures')
        assert.ok(!/^(?:\.env.*|.*\.(?:pem|key|p12|jks|mobileprovision))$/i.test(name),
          'Remove keys and credentials before sharing a capture')
        files.push([relative, digest(readFileSync(path))])
      }
    }
  }
  collect(root, '')
  assert.ok(files.length > 0, 'Empty capture')
  return { count: files.length, sha256: digest(JSON.stringify(files)) }
}

function validateLane(root, expected) {
  const { stage, sha, tree, platform } = expected
  const run = JSON.parse(artifact(root, 'run.json'))
  assert.equal(run.status, 'PASS')
  assert.equal(run.gate, true)
  assert.equal(run.bundleSha256, fixtures['render.js'])
  for (const field of ['stage', 'platform', 'sha', 'tree', 'base', 'head']) {
    assert.equal(run[field], expected[field], 'Recorded ' + field + ' mismatch')
  }
  assert.deepEqual(run.unexecuted, [])
  const id = stage === 'w13' ? 'W13' : 'P16'
  const trace = artifact(root, 'events.jsonl').toString().trim().split('\n').map(row => JSON.parse(row))
  assert.equal(trace[0].type, 'start')
  assert.equal(trace.at(-1).type, 'end')
  assert.equal(trace.at(-1).status, 'PASS')
  assert.ok(trace.every(event => event.sha === sha), 'Wrong trace commit')
  assert.deepEqual(run.steps.map(step => step.id), ['checkout', 'toolchain', id])
  for (const step of run.steps) {
    assert.ok(step.executed && step.status === 'PASS' && step.exit === 0, 'Missing ' + step.id + ' execution')
    artifact(root, step.evidence)
    const matches = trace.filter(event => event.type === 'step-end' && event.id === step.id)
    assert.ok(matches.length === 1 && matches[0].status === 'PASS' && matches[0].exit === 0)
  }
  assert.deepEqual(run.steps[0].details, { sha, tree })
  const lane = run.steps.at(-1)
  assert.equal(lane.host, 'native-' + platform)
  assert.equal(lane.commands.length, 1)
  const [executable, script, ...args] = lane.commands[0]
  assert.equal(executable, 'node')
  assert.equal(script, 'tests/e2e/full/run.mjs')
  const required = ['--stage', stage, '--platform', platform, '--sha', sha, '--out']
  assert.deepEqual(args.slice(0, required.length), required)
  assert.match(args[required.length], /\/execution$/)
  assert.deepEqual(args.slice(required.length + 1), stage === 'candidate'
    ? ['--base', expected.base, '--head', expected.head] : [])
  const execution = join(root, 'execution')
  assert.ok(lstatSync(execution).isDirectory())
  const result = JSON.parse(artifact(execution, 'result.json'))
  assert.deepEqual(JSON.parse(artifact(root, 'matrix.json')), result)
  for (const check of ['wordpress', 'loadingOrder', 'ota', 'startup']) {
    assert.deepEqual(JSON.parse(artifact(root, check + '.json')), result.checks[check])
  }
  const actual = validateMatrix(execution, result, expected)
  assert.deepEqual(lane.details.inputs, actual)
  return actual
}

export function verifyPaired(directories, expected) {
  const builds = {}
  for (const platform of matrix.platforms) {
    assert.ok(directories[platform], 'Missing ' + platform + ' evidence directory')
    builds[platform] = validateLane(directories[platform], { ...expected, platform })
  }
  for (const input of ['render', 'extensions', 'web', 'hostTools']) {
    assert.equal(builds.ios[input], builds.android[input], 'Shared input mismatch for ' + input)
  }
}
