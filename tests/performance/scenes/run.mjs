import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { dirname, isAbsolute } from 'node:path'
import { mkdirSync } from 'node:fs'
import { runScenes, runSceneWarmups, validateScenes } from './archive.mjs'

const { values } = parseArgs({ options: {
  ...Object.fromEntries(['stage','platform','out','sha'].map(k => [k, { type: 'string' }])),
  physical: { type: 'boolean' }, review: { type: 'boolean' }, 'warmups-only': { type: 'boolean' }
} })
const { out, sha, stage, platform, physical = stage !== 'integration' } = values
assert(isAbsolute(out))
const identity = { sha, stage, platform, physical }
const warmupsOnly = values['warmups-only'] === true
assert(!warmupsOnly || (!values.review && values.physical === true && stage === 'integration'),
  'Warmups require --physical --stage integration and a fresh directory')
const collect = warmupsOnly ? runSceneWarmups : runScenes
if (!values.review) mkdirSync(dirname(out), { recursive: true })
const result = values.review ? validateScenes(out, identity) :
  await collect({ out, ...identity, onProgress: ({ cell, cells, rows, key, status }) => {
    console.log('Recorded', cell + 1, 'of', cells, key, rows, 'trials', status)
  } })
console.log({ ...identity, status: result.status, trials: result.trials ?? result.total,
  report: result.evidence ?? 'analysis.json', reason: result.reason })
if (result.status !== 'PASS') process.exitCode = result.status === 'BLOCKED' ? 2 : 1
