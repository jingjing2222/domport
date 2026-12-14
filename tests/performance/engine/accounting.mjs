import assert from 'node:assert/strict'

const viewKinds = new Set(['box','text','image','editor','button','scroll'])
const sha256 = /^[0-9a-f]{64}$/
const count = (n, key) => assert(Number.isSafeInteger(n) && n >= 0, key)
const fields = ['allocations','allocatedBytes','reallocations','nodeCopies','bindingCalls','layoutVisits','flushes','mounts','acknowledgements']
const extended = ['layoutPasses','recomputedInputs','stylePasses','fullStylePasses','matchedElements']
export const totals = () => Object.fromEntries([...fields,...extended,'frameworkCommits','settledUpdates','wireBytes'].map(k=>[k,0]))

// Validate every field, including discarded warmups. A sum can lose
// precision even if both its operands were representable safe integers.
export function accumulate(target, key, value) {
  count(value,key)
  if (!target) return
  const next = target[key] + value
  assert(Number.isSafeInteger(next),'counter overflow: '+key)
  target[key] = next
}

export function add(cost, target, boot = false) {
  for (const key of boot ? fields : [...fields,...extended]) {
    accumulate(target,key,cost[key])
  }
  assert(cost.reallocations <= cost.allocations)
  assert(cost.allocatedBytes >= cost.allocations)
}

export function submitted(batch, target) {
  add(batch.cost,target)
  add(batch.idle,target)
  count(batch.revision, 'revision')
  count(batch.ops, 'operations')
  count(batch.creations, 'creations')
  assert(Array.isArray(batch.created),'created views must be an array')
  assert.equal(batch.creations,batch.created.length)
  for (const kind of batch.created) assert(viewKinds.has(kind),'unknown created view')
  assert.match(batch.opsHash,sha256)
  assert(batch.ops > 0 && batch.creations <= batch.ops)
  assert.equal(batch.cost.flushes,1)
  assert.equal(batch.cost.mounts,1)
  assert.equal(batch.cost.acknowledgements,1)
  assert.equal(batch.idle.flushes,1)
  assert.equal(batch.idle.mounts,0)
  assert.equal(batch.idle.acknowledgements,0)
  assert.equal(batch.idle.layoutPasses,0)
  wire(batch.wireBytes,target)
}

function wire(bytes, target) {
  assert(Number.isSafeInteger(bytes) && bytes > 32,'invalid encoded mount size')
  accumulate(target,'wireBytes',bytes)
}

export function hydration(h, target) {
  add(h.cost,target)
  const change = h.submission
  add(change,target)
  assert.equal(change.flushes,1)
  assert(change.mounts === change.acknowledgements,'hydration acknowledgement')
  if (change.mounts === 0) {
    assert(h.wireBytes === null,'unexpected hydration payload')
    return 0
  }
  assert.equal(change.mounts,1)
  wire(h.wireBytes,target)
  return 1
}

export function verifyAction(action, expectedId, commit) {
  assert(Number.isSafeInteger(action.id) && action.id > 0,'invalid action id')
  assert(action.id === expectedId,'action id changed')
  const frame = action.frame
  assert(frame && [frame.x,frame.y,frame.width,frame.height].every(Number.isFinite),'invalid action geometry')
  assert(frame.width > 0 && frame.height > 0,'empty action frame')
  assert.equal(frame.width,commit.width)
  assert.equal(action.text,commit.label)
}
