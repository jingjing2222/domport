import assert from 'node:assert/strict'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkRust, invokeTask, nativePrerequisites, prepare } from '../../../scripts/ci/lanes.mjs'
import { parse, root } from '../../../scripts/ci/run.mjs'
import { Blocked, Recorder, save } from '../../harness/log.mjs'
import { startup } from '../../bench-startup/archive.mjs'
import { runEngine } from '../../performance/engine/index.mjs'
import { runEngineIOS } from '../../performance/ios/engine.mjs'
import { runScenes } from '../../performance/scenes/archive.mjs'
import { inspectDevice } from './devices/index.mjs'
import { Unavailable } from './devices/identity.mjs'
import { interaction } from './interaction/index.mjs'
import { verifyArm64 } from './arm64.mjs'
import { assemble } from './matrix.mjs'
import { worst } from './partial.mjs'
import { attach } from './receipts.mjs'
import { remote } from './remote.mjs'
import { checkout, direct, hardware, steps } from './schedule.mjs'
import { runStandards } from './standards.mjs'

function requireResult(receipt, sha, id) {
  assert.equal(receipt.sha, sha)
  if (['BLOCKED', 'NOT RUN', 'UNEXECUTED'].includes(receipt.status))
    throw new Blocked(receipt.reason ?? id + ' unavailable')
  assert.equal(receipt.status, 'PASS', id + ' did not pass')
  assert(!receipt.smoke && !receipt.diagnostic && receipt.acceptance !== false)
}

async function physical(run, key) {
  const { platform, sha, out } = key
  const drivers = { interaction, counters: platform === 'ios' ? runEngineIOS : runEngine,
    O06: startup, scenes: runScenes }
  for (const id of hardware) {
    await run.step(id, platform, async ({ write }) => {
      const device = inspectDevice(platform)
      if (!device.available) throw new Blocked(device.reason)
      const onProgress = progress => write(JSON.stringify(progress) + '\n')
      try {
        const target = id === 'interaction' ? out : join(out, id)
        const result = await drivers[id]({ ...key, out: target, physical: true, onProgress })
        requireResult(result, sha, id)
        if (id === 'interaction') {
          assert.equal(result.evidence, 'interaction/proof.json')
          return { proof: result.evidence }
        }
        assert.equal(result.physical, true)
        return { result: id + '/result.json' }
      } catch (error) {
        if (error instanceof Unavailable) throw new Blocked(error.message)
        throw error
      }
    })
  }
}

async function execute(run, key) {
  const { out, platform } = key
  if (!await prepare(run)) return
  await checkRust(run)
  await run.step('workspace', 'shared', async ({ exec }) => {
    await exec(['cargo', 'test', '--workspace', '--locked'])
    await exec(['cargo', 'test', '--workspace', '--all-features', '--locked'])
    await exec(['cargo', 'clippy', '--locked', '--workspace', '--all-targets', '--all-features', '--', '-D', 'warnings'])
  })
  await run.step('generation', 'shared', async ({ exec }) => {
    for (let pass = 0; pass < 2; ++pass) {
      await exec(['node', 'contracts/codegen/main.mjs', 'all', '--check'])
      await exec(['node', 'examples/web/build.mjs', '--check'])
      checkout(key)
    }
    return { repeated: 2, diff: 'clean' }
  })
  const environment = await nativePrerequisites(run)
  const ready = platform === 'ios' ? environment?.pinnedSimulator : environment?.pinnedEmulator
  if (ready) {
    await run.step('arm64', platform, async ({ exec }) => {
      await exec(['bash', 'tests/e2e/full/arm64.sh', platform, join(out, 'arm64')])
      return verifyArm64(out, platform)
    })
  } else run.unavailable('arm64', 'Pinned virtual target unavailable', 'BLOCKED', true)
  for (const task of direct(platform)) {
    if (task.scope !== 'shared' && !ready) {
      run.unavailable(task.id, 'Pinned virtual target unavailable', 'BLOCKED', true)
    } else await invokeTask(run, task, true)
  }
  await run.step('remote', platform, async () => {
    const checks = await remote(key)
    const file = attach({ out }, 'remote-checks.json', checks)
    const status = worst(Object.values(checks))
    if (status === 'BLOCKED' || status === 'NOT RUN') throw new Blocked('Remote workloads unavailable')
    assert.equal(status, 'PASS', 'Remote workloads failed')
    return { index: file }
  })
  await runStandards(run)
  await physical(run, key)
}

export async function main(argv) {
  process.chdir(root)
  const { sha, stage, platform, base, head, out } = parse(['full', ...argv])
  const key = { sha, stage, platform, base, head, out }
  const outside = relative(root, out)
  assert(outside === '..' || outside.startsWith('..' + sep), 'Store evidence outside the checkout')
  const tree = checkout(key)
  const run = new Recorder({ ...key, tree, mode: 'matrix', gate: true })
  await execute(run, key)
  assert.equal(checkout(key), tree)
  const exit = run.finish()
  const report = await assemble({ out, summary: run.summary })
  const outcome = worst(Object.values(report.checks))
  save(join(out, 'result.json'), report)
  for (const [check, cell] of Object.entries(report.checks)) console.log(cell.status, check, cell.evidence)
  if (outcome === 'FAIL' || exit === 1) return 1
  if (outcome !== 'PASS' || exit !== 0) return 2
  assert.deepEqual(run.summary.steps.map(row => row.id), steps(platform))
  return 0
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { process.exitCode = await main(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
