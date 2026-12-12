// Verify a real emitted report first. Mutate only disposable in-memory copies.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyCounters, verifyEngine } from './verify.mjs'

const out = process.argv[2]
const read = name => JSON.parse(readFileSync(join(out,name)))
const input = read('engine-input.json'), report = read('engine.json')
const {sha,stage,platform} = input
verifyEngine({out,sha,stage,platform})
assert.throws(()=>verifyEngine({out,sha,stage,platform:platform==='ios'?'android':'ios'}))
assert.throws(()=>verifyEngine({out,sha,platform,stage:stage==='integration'?'w13':'integration'}))
for (const [name,breakReport] of Object.entries({
  missingWarmup: r => r.block.rows.shift(),
  missingSample: r => r.grid.rows.pop(),
  staleRead: r => r.grid.rows[7].incremental.repeat.layoutVisits++,
  syncFlush: r => r.block.rows[6].incremental.write.flushes++,
  forgedReference: r => r.block.rows[10].full.read.fullStylePasses=0,
  differentFrame: r => r.block.rows[20].incremental.geometry[0][2]++,
  differentMount: r => r.grid.rows[10].full.mount.opsHash='f'.repeat(64),
  idleMount: r => r.block.rows[40].full.mount.idle.mounts++,
  missingBinding: r => r.grid.rows[100].incremental.write.bindingCalls=0,
  missingAllocations: r => delete r.block.rows[15].incremental.write.allocations,
  missingGeneration: r => delete r.react.rows[5].generation,
  staleGeneration: r => r.vue.rows[53].generation++,
  lostCommit: r => r.react.rows[21].actions[0].frameworkCommits--,
  missingClick: r => r.vue.rows[72].report.clicks.pop(),
  failedRequest: r => r.vue.rows[51].report.errors.push('Quota'),
  wrongFramework: r => r.vue.rows[35].digest=r.react.rows[35].digest,
})) {
  const copy = structuredClone(report)
  breakReport(copy)
  assert.throws(()=>verifyCounters(copy,input),undefined,'accepted '+name)
  console.log('REJECTED',name)
}
