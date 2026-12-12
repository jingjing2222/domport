import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAbsolute, resolve } from 'node:path'
import { matrix, fullStages } from '../../tests/harness/evidence.mjs'
import { inspect, runtimeVersions } from '../../tests/harness/environment.mjs'
import { git, Recorder } from '../../tests/harness/log.mjs'
import { archive, fast, full, integration, invokeTask, mobile, pendingMatrix, prepare, services, tasks } from './lanes.mjs'

export const root = fileURLToPath(new URL('../../', import.meta.url))
const shaPattern = /^[a-f0-9]{40}$/

export function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: Object.fromEntries(['id', 'platform', 'stage', 'sha', 'out', 'service', 'base', 'head']
      .map(key => [key, { type: 'string' }]))
  })
  const [mode] = positionals
  const modes = ['list', 'fast', 'integration', 'mobile', 'task', 'full', 'services', 'doctor']
  assert.ok(positionals.length === 1 && modes.includes(mode), 'Expected one of ' + modes.join(', '))
  if (mode === 'list') return { mode }
  assert.ok(values.out && isAbsolute(values.out), 'Use a fresh absolute --out path')
  if (values.sha) assert.match(values.sha, shaPattern, 'Expected the full checked-out SHA')
  const task = tasks.find(t => t.id === values.id)
  if (mode === 'task') assert.ok(task, 'Unknown work order')
  else if (mode === 'mobile' && values.id) assert.ok(['P07', 'P08', 'P13'].includes(values.id))
  else assert.equal(values.id, undefined, '--id requires task or paired mobile mode')
  const gate = mode === 'full' || task?.scope === 'full'
  const platform = values.platform ?? (['ios', 'android'].includes(task?.scope) ? task.scope : 'shared')
  const native = mode === 'integration' || gate || ['ios', 'android', 'both'].includes(task?.scope)
  if (native) assert.ok(matrix.platforms.includes(platform), 'Pass --platform ios or --platform android')
  else assert.equal(platform, 'shared')
  if (['ios', 'android'].includes(task?.scope)) assert.equal(platform, task.scope)
  const stage = values.stage ?? (task?.id === 'W13' ? 'w13' : gate ? undefined : 'integration')
  if (gate) {
    assert.ok(fullStages.includes(stage), 'Full suites require --stage w13, candidate or main')
    assert.match(values.sha ?? '', shaPattern, 'Full suites require --sha')
    if (task?.id === 'W13') assert.equal(stage, 'w13')
    if (task?.id === 'P16') assert.ok(matrix.stages.includes(stage))
    if (stage === 'candidate') {
      assert.match(values.base ?? '', shaPattern, 'Candidate requires --base')
      assert.match(values.head ?? '', shaPattern, 'Candidate requires --head')
    }
  } else assert.equal(stage, 'integration')
  if (stage !== 'candidate') assert.ok(!values.base && !values.head, 'Base/head belong to the candidate')
  assert.ok(!values.service || (mode === 'services' && ['references', 'wordpress', 'all'].includes(values.service)))
  return { ...values, mode, platform, stage, gate }
}

async function run(argv) {
  process.chdir(root)
  const options = parse(argv)
  if (options.mode === 'list') {
    console.log(JSON.stringify(tasks, null, 2))
    return 0
  }
  const sha = git('rev-parse', 'HEAD')
  const context = { ...options, sha, tree: git('rev-parse', 'HEAD^{tree}') }
  const record = new Recorder(context)
  if (options.gate) archive(record, pendingMatrix(context, 'NOT RUN', 'Awaiting execution'))
  const verified = await record.step('checkout', 'git', () => {
    assert.equal(options.sha ?? sha, sha, 'The checkout does not match the requested build')
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked files')
    if (options.gate) {
      assert.equal(git('status', '--porcelain'), '', 'A clean checkout is required for a full gate')
      if (options.stage === 'candidate') {
        for (const parent of [options.head, options.base]) git('merge-base', '--is-ancestor', parent, sha)
      }
    }
    return { sha, tree: context.tree }
  })
  if (!verified) return record.finish()
  if (options.mode === 'doctor') {
    await record.step('versions', 'shared', runtimeVersions)
    for (const platform of matrix.platforms) await record.step('doctor-' + platform, platform, () => inspect(platform))
  } else if (await prepare(record)) {
    if (options.gate) await full(record)
    else if (options.mode === 'fast') await fast(record)
    else if (options.mode === 'integration') await integration(record)
    else if (options.mode === 'mobile') await mobile(record)
    else if (options.mode === 'services') await services(record, options.service)
    else await invokeTask(record, tasks.find(task => task.id === options.id))
  }
  return record.finish()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await run(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
