import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkReport } from '../../frameworks/checks.mjs'
import { androidImage, runners } from '../../harness/evidence.mjs'

const matrix = JSON.parse(readFileSync(new URL('../../../contracts/matrix/performance.json',import.meta.url)))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sha256 = /^[0-9a-f]{64}$/
const count = (n, key) => assert(Number.isSafeInteger(n) && n >= 0, key)
const fields = ['allocations','allocatedBytes','reallocations','nodeCopies','bindingCalls','layoutVisits','flushes','mounts','acknowledgements']
const extended = ['layoutPasses','recomputedInputs','stylePasses','fullStylePasses','matchedElements']
const totals = () => Object.fromEntries([...fields,...extended,'frameworkCommits','settledUpdates','wireBytes'].map(k=>[k,0]))

function add(cost, target, boot = false) {
  for (const key of boot ? fields : [...fields,...extended]) {
    count(cost[key], key)
    if (target) target[key] += cost[key]
  }
  assert(cost.reallocations <= cost.allocations)
  assert(cost.allocatedBytes >= cost.allocations)
}

function submitted(batch, target) {
  add(batch.cost,target)
  add(batch.idle,target)
  count(batch.revision, 'revision')
  count(batch.wireBytes, 'mount bytes')
  count(batch.ops, 'operations')
  count(batch.creations, 'creations')
  assert.equal(batch.creations,batch.created.length)
  assert.match(batch.opsHash,sha256)
  assert(batch.ops > 0 && batch.creations <= batch.ops && batch.wireBytes > 32)
  assert.equal(batch.cost.flushes,1)
  assert.equal(batch.cost.mounts,1)
  assert.equal(batch.cost.acknowledgements,1)
  assert.equal(batch.idle.flushes,1)
  assert.equal(batch.idle.mounts,0)
  assert.equal(batch.idle.acknowledgements,0)
  assert.equal(batch.idle.layoutPasses,0)
  if (target) target.wireBytes += batch.wireBytes
}

function samples(suite, visit) {
  assert.equal(suite.rows.length, matrix.samplesPerCell + matrix.warmupRuns)
  for (const [i,row] of suite.rows.entries()) {
    assert.equal(row.index,i)
    assert.equal(row.warmup,i < matrix.warmupRuns)
    visit(row,i)
  }
}

function geometry(suite, summary, grid) {
  const order = Array.from({length:16},(_,i)=>'card-'+i)
  for (const initial of [suite.initial,suite.reference]) {
    add(initial.boot,null,true)
    submitted(initial.mount,null)
    assert(initial.mount.creations >= 49 && initial.boot.bindingCalls > 0)
    assert.equal(initial.mount.revision,1)
  }
  assert.equal(suite.initial.mount.opsHash,suite.reference.mount.opsHash)
  let savedInputs = 0
  samples(suite,(row,i)=>{
    const selected = 'card-'+(i * 7 % 16)
    if (i % 5 === 0) order.unshift(...order.splice(order.indexOf(selected),1))
    for (const kind of ['incremental','full']) {
      const result = row[kind], cold = kind === 'full'
      const target = row.warmup ? null : cold ? summary.reference : summary.counters
      for (const key of ['write','read','repeat']) {
        const cost = result[key]
        add(cost,target)
        assert(cost.bindingCalls > 0 && cost.allocations > 0)
        assert.equal(cost.flushes,0,'no host submission during synchronous DOM access')
        assert.equal(cost.mounts,0)
        assert.equal(cost.acknowledgements,0)
      }
      summary.ordinaryWriteUITrips += Math.max(result.write.mounts,result.write.acknowledgements)
      summary.unchangedReadLayouts += result.repeat.layoutPasses
      assert.equal(result.write.layoutPasses,0,'write forced a layout')
      assert(result.write.nodeCopies > 0)
      assert(result.read.layoutVisits > 0 && result.read.layoutPasses > 0)
      assert.equal(result.read.fullStylePasses,Number(cold))
      assert(result.repeat.bindingCalls >= 32 * 3)
      assert.equal(result.repeat.layoutPasses,0)
      assert.equal(result.repeat.layoutVisits,0)
      assert.equal(result.repeat.recomputedInputs,0)
      assert.equal(result.repeat.stylePasses,0)
      submitted(result.mount,target)
      assert.equal(result.mount.revision,i+2)
      assert.equal(result.geometry.length,49)
      const cards = result.geometry.filter((_,index)=>index%3===1)
      assert.deepEqual(cards.map(c=>c[0]),order)
      for (const box of result.geometry) {
        assert.equal(box.length,11)
        assert(box.slice(1,7).every(Number.isFinite))
      }
      const current = cards.find(c=>c[0] === selected)
      assert.equal(current[4],32+i%11)
      assert.equal(current[8],'rgb(14, 116, 144)')
      assert(grid ? current[3] < 200 : current[3] > 300)
      // Every card is visited twice by the 32-iteration unchanged-read loop.
      assert.equal(result.checksum,cards.reduce((sum,c)=>sum+2*(c[3]+c[5]+c[6]),0))
    }
    const a=row.incremental, b=row.full
    if (!isDeepStrictEqual(a.geometry,b.geometry) ||
        a.mount.opsHash!==b.mount.opsHash || a.mount.wireBytes!==b.mount.wireBytes) {
      summary.incrementalDifferences++
    }
    if (!row.warmup) savedInputs += b.read.recomputedInputs - a.read.recomputedInputs
  })
  assert(savedInputs > 0,'the incremental path never skipped clean layout inputs')
}

function framework(suite, summary, digest, hydration) {
  samples(suite, (row,i)=>{
    assert.equal(row.surface,(hydration ? 6 : 5) + 2*i)
    // Each sample loads its first document on a fresh surface.
    assert.equal(row.generation,1)
    assert.equal(row.digest,digest)
    const target = row.warmup ? null : summary.counters
    add(row.boot,target,true)
    assert(row.boot.bindingCalls > 0)
    submitted(row.mount,target)
    assert.equal(row.mount.revision,1)
    assert(row.mount.creations > 0)
    let revision = 1
    if (hydration) {
      add(row.hydration.cost,target)
      const change = row.hydration.submission
      add(change,target)
      assert.equal(change.flushes,1)
      assert.equal(change.mounts,change.acknowledgements)
      if (change.mounts) {
        assert.equal(change.mounts,1)
        assert(row.hydration.wireBytes > 32)
        if (target) target.wireBytes += row.hydration.wireBytes
        revision++
      } else assert.equal(row.hydration.wireBytes,null)
    } else assert.equal(row.hydration,null)
    checkReport(hydration ? 'vue-hydrate' : 'react-client',row.report)
    assert.deepEqual(row.initial.frameworkCommits,[0,0])
    assert.deepEqual(row.initial.commits,[row.report.commits[0]])
    assert.deepEqual(row.report.frameworkCommits,[0,0,1,1,2,2])
    if (target) {
      target.frameworkCommits += row.initial.frameworkCommits.length
      target.settledUpdates += row.initial.commits.length
    }
    assert.equal(row.actions.length,2)
    for (const [offset,action] of row.actions.entries()) {
      assert.equal(action.count,offset+1)
      add(action.cost,target)
      assert(action.cost.bindingCalls > 0 && action.cost.layoutPasses > 0)
      assert.deepEqual(action.diagnostics,[])
      submitted(action.mount,target)
      assert.equal(action.mount.revision,++revision)
      // Vue assigns textContent and replaces the label's text node. The
      // actionable button and editor must survive even when this happens.
      assert(action.mount.created.every(kind=>kind==='text'))
      const commit = row.report.commits[action.count]
      assert.equal(action.action.frame.width,commit.width)
      assert.equal(action.action.text,commit.label)
      assert.equal(action.action.id,row.actions[0].action.id)
      assert.equal(action.frameworkCommits,row.report.frameworkCommits.filter(n=>n===action.count).length)
      assert.equal(action.settledUpdates,1)
      if (target) {
        target.frameworkCommits += action.frameworkCommits
        target.settledUpdates += action.settledUpdates
      }
    }
  })
}

// The archived observations, never a precomputed status or aggregate, establish
// the engine verdict. Warmup rows are validated before excluding their counts.
export function verifyCounters(report, inputs) {
  assert.equal(report.protocol,1)
  assert.equal(report.samples,matrix.samplesPerCell)
  assert.equal(report.warmups,matrix.warmupRuns)
  assert.equal(report.geometrySha256,hash(readFileSync(new URL('geometry.js',import.meta.url))))
  const summary = {ordinaryWriteUITrips:0,unchangedReadLayouts:0,incrementalDifferences:0,
    counters:totals(),reference:totals()}
  geometry(report.block,summary,false)
  geometry(report.grid,summary,true)
  framework(report.react,summary,hash(inputs.reactClient),false)
  framework(report.vue,summary,hash(inputs.vueHydrate),true)
  for (const key of ['ordinaryWriteUITrips','unchangedReadLayouts','incrementalDifferences']) {
    assert.equal(summary[key],matrix.pass[key])
  }
  for (const totals of [summary.counters,summary.reference]) {
    totals.copies = totals.nodeCopies
    for (const key of ['allocations','bindingCalls','layoutVisits','mounts','copies']) assert(totals[key]>0,key)
  }
  return summary
}

export function verifyEngine({out,stage,sha,platform}) {
  const read = name => {
    const path = join(out,name)
    const info = lstatSync(path)
    assert(info.isFile() && info.size && info.size <= 24*1024*1024,name)
    return readFileSync(path)
  }
  const bytes=read('engine.json'), rawInput=read('engine-input.json')
  const report=JSON.parse(bytes), input=JSON.parse(rawInput), device=JSON.parse(read('engine-device.json'))
  assert.match(sha,/^[0-9a-f]{40}$/)
  assert(['w13','candidate','main','integration'].includes(stage))
  assert(['ios','android'].includes(platform))
  for (const doc of [input,report]) {
    assert.equal(doc.sha,sha)
    assert.equal(doc.platform,platform)
    assert.equal(doc.stage,stage)
  }
  assert.equal(report.release,true)
  assert.equal(report.os,platform)
  assert.equal(report.inputSha256,hash(rawInput))
  const assets = JSON.parse(read('frameworks/assets.json'))
  for (const [name,source] of [['react-client',input.reactClient],['vue-hydrate',input.vueHydrate]]) {
    assert.equal(source,read('frameworks/'+name+'.json').toString('utf8'))
    assert.equal(JSON.parse(source).name,name)
    assert.equal(hash(source), assets[name].digest)
  }
  assert.match(device.binarySHA256,sha256)
  const physical = stage!=='integration'
  assert.equal(device.physical,physical,'simulator evidence cannot satisfy physical performance')
  assert.equal(report.simulator,platform==='ios'&&!physical)
  if (physical || platform==='ios') {
    const pin = runners[platform][physical?'physical':'simulator']
    assert.equal(device.device,pin.model)
    assert.equal(device.osBuild,pin.build ?? pin.fingerprint)
    assert.equal(report.arch,'aarch64')
    if (platform==='android') {
      assert(device.screen.endsWith(pin.screen))
      assert(device.density.endsWith(' '+pin.overrideDpi))
    }
  } else {
    assert(['aarch64','x86_64'].includes(report.arch))
    const pin = androidImage({stage,abi:report.arch==='aarch64'?'arm64-v8a':'x86_64',
      osBuild:device.osBuild,screen:device.screen,density:device.density})
    assert.equal(device.device,pin.model)
  }
  assert.equal(device.target,platform==='android'?report.arch+'-linux-android':
    physical?'aarch64-apple-ios':'aarch64-apple-ios-sim')
  const metrics=verifyCounters(report,input)
  return {status:'PASS',sha,stage,platform,physical,diagnostic:!physical,evidence:'engine.json',
    digest:hash(bytes),device:device.device,osBuild:device.osBuild,binarySHA256:device.binarySHA256,
    samplesPerCell:matrix.samplesPerCell,warmupRuns:matrix.warmupRuns,...metrics}
}
