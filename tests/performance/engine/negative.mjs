// Verify a real emitted report first. Mutate only disposable in-memory copies.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyCounters, verifyEngine } from './verify.mjs'

const out = process.argv[2]
const read = name => JSON.parse(readFileSync(join(out,name)))
const input = read('engine-input.json'), report = read('engine.json')
const {sha,stage,platform} = input
const valid = verifyEngine({out,sha,stage,platform})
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
  assert.throws(()=>verifyCounters(copy,input),{code:'ERR_ASSERTION'},'accepted '+name)
  console.log('REJECTED',name)
}

// A valid hydration with no changed props may have no mount. In that case
// even a correctly typed byte count would be a spurious payload.
const wireError = (i, reason) => report.vue.rows[i].hydration.submission.mounts ? reason : 'unexpected hydration payload'
for (const [name,[message,change]] of Object.entries({
  missingId: ['invalid action id', r => { for(const a of r.react.rows[7].actions) delete a.action.id }],
  nullId: ['invalid action id', r => { for(const a of r.vue.rows[5].actions) a.action.id=null }],
  zeroId: ['invalid action id', r => { for(const a of r.react.rows[5].actions) a.action.id=0 }],
  missingHeight: ['invalid action geometry', r => { delete r.vue.rows[6].actions[1].action.frame.height }],
  emptyHeight: ['empty action frame', r => r.react.rows[1].actions[0].action.frame.height=0],
  badOrigin: ['invalid action geometry', r => r.react.rows[7].actions[0].action.frame.x='30'],
  missingCoordinate: ['invalid action geometry', r => { delete r.vue.rows[5].actions[0].action.frame.y }],
  inventedCreation: ['unknown created view', r => r.react.rows[5].mount.created[0]='canvas'],
  fakeCreationList: ['created views must be an array', r => r.vue.rows[4].mount.created='x'.repeat(r.vue.rows[4].mount.creations)],
  unsafeTotal: ['counter overflow: allocatedBytes', r => r.react.rows[6].boot.allocatedBytes=Number.MAX_SAFE_INTEGER],
  overflowReference: ['counter overflow: allocatedBytes', r => r.grid.rows[9].full.write.allocatedBytes=Number.MAX_SAFE_INTEGER],
  unsafeWire: ['counter overflow: wireBytes', r => r.vue.rows[12].mount.wireBytes=Number.MAX_SAFE_INTEGER],
  fractionalHydration: [wireError(5,'invalid encoded mount size'), r => r.vue.rows[5].hydration.wireBytes=40.5],
  textHydration: [wireError(6,'invalid encoded mount size'), r => r.vue.rows[6].hydration.wireBytes='64'],
  unsafeHydrationTotal: [wireError(7,'counter overflow: wireBytes'), r => r.vue.rows[7].hydration.wireBytes=Number.MAX_SAFE_INTEGER],
  badWarmup: [wireError(0,'invalid encoded mount size'), r => r.vue.rows[0].hydration.wireBytes='96'],
})) {
  const copy = structuredClone(report)
  change(copy)
  assert.throws(()=>verifyCounters(copy,input),{code:'ERR_ASSERTION',message},'accepted '+name)
  console.log('REJECTED',name)
}
assert.deepEqual(verifyEngine({out,sha,stage,platform}),valid)
