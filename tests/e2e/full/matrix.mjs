import assert from 'node:assert/strict'
import { pendingMatrix } from '../../../scripts/ci/lanes.mjs'
import { matrix, validateMatrix } from '../../harness/evidence.mjs'
import { validateInteraction } from './interaction/index.mjs'
import { conformance } from './conformance.mjs'
import { launch, performance } from './measurements.mjs'
import { partial, worst } from './partial.mjs'
import { build, hostTools, isolation, ota, web } from './product.mjs'
import { attach, include, read, ref, stageTimes, stepRecord } from './receipts.mjs'
import { remote } from './remote.mjs'
import { setup, steps } from './schedule.mjs'

function failure(error) {
  // Only source locations and error classes enter the status file.
  const line = /\/(tests|scripts)\/([A-Za-z0-9_./-]+\.mjs):(\d+):/.exec(error.stack ?? '')
  return 'Evidence validation failed ' + (line ? line[2] + ' line ' + line[3] : error.name)
}

function problems(options, name, state, reason, evidence = 'events.jsonl') {
  const cell = pendingMatrix(options, state, reason).checks[name]
  cell.evidence = evidence
  return cell
}

function interaction(options) {
  const { out, sha } = options
  const evidence = 'interaction/proof.json'
  validateInteraction(out, read(out, evidence), options)
  return { sha, status: 'PASS', evidence, sha256: ref(out, evidence).sha256 }
}

function records(options, checks) {
  for (const name of ['wordpress', 'loadingOrder']) {
    const check = checks[name]
    assert.equal(check.sha, options.sha)
    options.report.checks[name] = check.status === 'PASS' ? check :
      { ...problems(options, name, check.status, check.reason, 'remote-checks.json'), sources: check.sources }
  }
}

// Re-run every semantic verifier during review and regenerate links in
// memory. Success from one assembly must never be input to another.
export async function assemble({ out, summary, review = false }) {
  const report = pendingMatrix(summary, 'NOT RUN', 'Awaiting execution')
  const { platform, stage, sha } = summary
  const options = { out, summary, review, report, platform, stage, sha, times: stageTimes(out, summary) }
  const checks = report.checks
  const log = new Map(summary.steps.map(row => [row.id, row]))
  assert.equal(log.size, summary.steps.length)
  const gate = (name, required, dependencies, evaluate) => {
    const missing = [...required.map(id => [id, log.get(id)]),
      ...dependencies.map(key => [key, checks[key]])].filter(([, row]) => row?.status !== 'PASS')
    if (missing.length) {
      const status = worst(missing.map(([, row]) => row ?? { status: 'NOT RUN' }))
      const reason = missing.map(([key, row]) => key + ' ' + (row?.status ?? 'NOT RUN')).join(', ')
      checks[name] = problems(options, name, status, reason, missing[0][1]?.evidence)
      return
    }
    try {
      for (const id of required) stepRecord(out, summary, id)
      checks[name] = evaluate(options)
    } catch (error) {
      if (review) throw error
      const reason = failure(error)
      console.error(name, reason)
      const pointer = attach(options, 'checks/' + name + '/failure.json', { name, reason, sha, stage, platform })
      checks[name] = problems(options, name, 'FAIL', reason, pointer.path)
    }
  }
  const webStep = log.get('remote')
  if (webStep && (webStep.executed || webStep.status === 'BLOCKED')) {
    try {
      const saved = read(out, 'remote-checks.json')
      if (review) assert.deepEqual(await remote({ out, sha, stage, platform, verifyOnly: true }), saved)
      records(options, saved)
      if (webStep.status === 'PASS') {
        assert.equal(worst([checks.wordpress, checks.loadingOrder]), 'PASS')
        stepRecord(out, summary, 'remote')
      }
    } catch (error) {
      if (review) throw error
      for (const name of ['loadingOrder', 'wordpress'])
        checks[name] = problems(options, name, 'FAIL', failure(error), webStep.evidence)
    }
  } else if (webStep) {
    for (const name of ['loadingOrder', 'wordpress'])
      checks[name] = problems(options, name, webStep.status, 'Remote suites ' + webStep.status, webStep.evidence)
  }

  const ios = platform === 'ios'
  gate('render', ['P14'], [], opts => include(opts, 'render', 'P14'))
  gate('extensions', ['P15'], [], opts => include(opts, 'extensions', 'P15'))
  gate('interaction', ['W07', 'W08', 'W09', 'interaction'], ['extensions'], interaction)
  gate('build', [...setup, 'P00', 'P01', 'P02', 'P03', ios ? 'P04' : 'P05',
    'P06', 'P07', 'P08', ios ? 'P09' : 'P10', ios ? 'P11' : 'P12', 'P13', 'W05'],
  ['render', 'extensions'], build)
  gate('web', ['W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'remote'], ['loadingOrder'], web)
  gate('isolation', ['P08', 'W10', 'W11', 'S01'], ['extensions'], isolation)
  gate('hostTools', ['S01', 'W12', 'O04', 'O05', 'remote'], ['render', 'loadingOrder'], hostTools)
  gate('ota', ['O01', 'O02', 'O03', 'O04', 'O05'], [], ota)
  gate('startup', ['O06'], [], launch)
  gate('performance', ['counters', 'scenes'], [], performance)
  gate('conformance', steps(platform), matrix.checks.filter(name => name !== 'conformance'), conformance)
  if (worst(Object.values(checks)) === 'PASS') validateMatrix(out, report, summary)
  else partial(out, report, summary)
  return report
}
