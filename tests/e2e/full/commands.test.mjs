import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { builtinCommands, invokeTask, tasks } from '../../../scripts/ci/lanes.mjs'
import { digest } from '../../harness/evidence.mjs'
import { git, Recorder } from '../../harness/log.mjs'
import { checkCommands, expectedCommands } from './commands.mjs'

const summary = { sha: git('rev-parse', 'HEAD'), stage: 'w13', platform: 'ios',
  invocation: ['tests/e2e/full/run.mjs', '--out', '/tmp/capture/execution'] }
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'domport-command-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('typed code generators and iOS replay must run every command in order', () => {
  const id = 'P03'
  const plan = builtinCommands('@codegen')
  assert.deepEqual(expectedCommands(summary, { id }), plan)
  plan.shift()
  assert.equal(builtinCommands('@codegen').length, 2)
  assert.throws(() => checkCommands('', summary, { id, commands: plan }), /sequence/)
  const replay = expectedCommands(summary, { id: 'P04' })
  assert.equal(replay[1][1], 'examples/ios/check-replay.mjs')
  assert.throws(() => checkCommands('', summary, { id: 'P04', commands: replay.slice(0, 1) }), /sequence/)
  for (const id of ['rust', 'workspace', 'mobile-link', 'sdk-build', 'arm64', 'toolchain', 'P06']) {
    for (const platform of ['ios', 'android']) {
      assert.throws(() => checkCommands('', { ...summary, platform }, { id, commands: [] }))
    }
  }
})

test('successful output cannot cover a different command, exit or byte range', async t => {
  const out = join(temporary(t), 'run')
  const run = new Recorder({ ...summary, out, mode: 'matrix' })
  run.summary.invocation = summary.invocation
  await invokeTask(run, tasks.find(task => task.id === 'P03'))
  const row = run.summary.steps[0]
  assert.equal(row.status, 'PASS')
  assert.equal(checkCommands(out, run.summary, row).length, 2)
  for (const change of [
    r => r.commands.shift(),
    r => r.commands.reverse(),
    r => r.completions.shift(),
    r => r.completions[0].length++,
    r => r.completions[1].start = r.completions[0].start,
    r => r.completions[1].exit = 1,
    r => r.completions[1].index = 0
  ]) {
    const forged = structuredClone(row)
    change(forged)
    assert.throws(() => checkCommands(out, run.summary, forged))
  }
  const log = join(out, 'P03.log')
  const original = readFileSync(log)
  original[row.completions[1].start] ^= 1
  writeFileSync(log, original)
  assert.throws(() => checkCommands(out, run.summary, row))
})

test('the second Rust test report cannot supply coverage to the first test invocation', t => {
  const out = temporary(t)
  const id = 'workspace'
  const commands = expectedCommands(summary, { id })
  const blocks = commands.map((argv, i) => '$ ' + argv.join(' ') + '\n' +
    (i < 2 ? 'test result: ok. ' + i + ' passed; 0 failed; 0 ignored;\n' : 'Finished\n'))
  writeFileSync(join(out, id + '.log'), blocks.join(''))
  let offset = 0
  const completions = blocks.map((block, index) => {
    const start = offset
    offset += block.length
    return { index, start, length: block.length, sha256: digest(block), exit: 0 }
  })
  assert.throws(() => checkCommands(out, summary, { id, commands, completions }), /No Rust tests/)
})
