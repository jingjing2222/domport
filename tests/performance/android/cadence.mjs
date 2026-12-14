import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest } from './build.mjs'
import { verifyAndroid } from './index.mjs'
import { artifact } from '../../harness/evidence.mjs'

// Postprocess verified callbacks only. This is diagnostic attribution by
// proximity. The original frameStats still determines every rate stratum.
export function cadenceSummary(clock) {
  const {frames,modes,modeMilliHz,hz}=clock.cadence
  const expected=clock.expectedPeriods.map(BigInt)
  const periods=clock.periods.map(BigInt)
  const input=BigInt(clock.input)
  const changes={expected:0,mode:0,rate:0}
  const outside={transition:0,adjacent:0,stable:0}
  const transitions=[]
  const switched=periods.map((_,i)=>{
    const period=i>0 && expected[i]!==expected[i-1]
    const mode=modes[i]!==modes[i+1]
    const rate=modeMilliHz[i]!==modeMilliHz[i+1]
    if(period) changes.expected++
    if(mode) changes.mode++
    if(rate) changes.rate++
    if(!period && !mode && !rate) return false
    transitions.push({interval:i,relativeNs:String(BigInt(frames[i+1])-input),
      fromMilliHz:modeMilliHz[i],toMilliHz:modeMilliHz[i+1]})
    return true
  })
  let duplicates=0
  for(const [i,period] of periods.entries()){
    if(period===0n){duplicates++;continue}
    // Divide missed frames by the nearest positive multiple of the
    // per-frame expectation. Compare to the requested rate, including
    // both endpoints of the 5% band. Do not convert absolute clocks.
    const e=expected[i]
    assert(e>0n)
    const multiple=(2n*period+e)/(2n*e)||1n
    const actual=20n*period*BigInt(hz),target=multiple*1_000_000_000n
    if(actual>=19n*target && actual<=21n*target) continue
    if(switched[i]) outside.transition++
    else if(switched[i-1] || switched[i+1]) outside.adjacent++
    else outside.stable++
  }
  return {hz,intervals:periods.length,duplicates,changes,outside,transitions}
}

export function describeCell(out) {
  const record=JSON.parse(artifact(out,'record.json'))
  const checked=(name,ref)=>{
    assert.equal(ref.path,name)
    const bytes=artifact(out,name)
    assert.equal(digest(bytes),ref.sha256)
    return bytes
  }
  const schedule=JSON.parse(checked('schedule.json',record.plan))
  assert.equal(schedule.platform,'android')
  assert.equal(record.cell,schedule.cell)
  const journal=checked('trials.jsonl',record.trials)
  assert.equal(journal.at(-1),10)
  const rows=journal.toString('utf8').slice(0,-1).split('\n').map(row=>JSON.parse(row))
  const samples=verifyAndroid({out,record,rows,schedule})
  return {sha:schedule.sha,cell:schedule.cell,diagnostic:true,
    trials:samples.map(({trial,status,clock})=>({
      index:trial.index,host:trial.host,status,
      cadence:status==='PASS'?cadenceSummary(clock):null
    }))}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  assert(process.argv.length>2,'Pass one or more completed Android scene directories')
  for(const dir of process.argv.slice(2)) console.log(JSON.stringify(describeCell(resolve(dir))))
}
