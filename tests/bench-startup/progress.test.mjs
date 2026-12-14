import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startupProgress } from './progress.mjs'

test('startup interruptions preserve earlier failures and require matching Android row delivery',()=>{
  const sha='d'.repeat(40)
  const groups=[0,1,2].map(cell=>['native','webview'].map((host,i)=>({cell,host,index:cell*2+i})))
  const pass=trial=>({trial,sha,status:'PASS'})
  const fail=trial=>({...pass(trial),status:'FAIL',reason:'missing tap'})
  const report=(status,completedCells,partialRows,failedRows)=>
    ({status,acceptance:false,completedCells,partialRows,failedRows})
  const make=platform=>startupProgress(groups,sha,platform)
  for(const platform of ['ios','android']) {
    const progress=make(platform)
    const android=platform==='android'
    const first=[fail(groups[0][0]),pass(groups[0][1])]
    const second=groups[1].map(pass)
    assert.deepEqual(progress.interruption(true),report('BLOCKED',0,0,0))
    assert.deepEqual(progress.interruption(false),report('FAIL',0,0,0))
    if(android) {
      assert.throws(()=>progress.finish(first))
      progress.onRow(first[0])
      assert.deepEqual(progress.interruption(true),report('FAIL',0,1,1))
      assert.throws(()=>progress.finish(first))
      progress.onRow(first[1])
      assert.throws(()=>progress.finish(groups[0].map(pass)))
    } else assert.throws(()=>progress.onRow(first[0]))
    progress.finish(first)
    assert.deepEqual(progress.interruption(true),report('FAIL',1,0,1))
    if(android) second.forEach(progress.onRow)
    progress.finish(second)
    assert.deepEqual(progress.interruption(true),report('FAIL',2,0,1))
    if(android) {
      progress.onRow(fail(groups[2][0]))
      assert.deepEqual(progress.interruption(true),report('FAIL',2,1,2))
    }
    const clean=make(platform)
    const rows=groups[0].map(pass)
    if(android) {
      clean.onRow(rows[0])
      assert.deepEqual(clean.interruption(true),report('BLOCKED',0,1,0))
      clean.onRow(rows[1])
    }
    clean.finish(rows)
    assert.deepEqual(clean.interruption(true),report('BLOCKED',1,0,0))
  }
  const a=pass(groups[0][0]),b=pass(groups[0][1])
  for(const bad of [b,{...a,sha:'e'.repeat(40)},{...a,status:'SKIP'},
    {...a,trial:{...a.trial,index:1}}]) {
    const ios=make('ios'),android=make('android')
    assert.throws(()=>ios.finish([bad,b]))
    assert.throws(()=>android.onRow(bad))
    for(const tracker of [ios,android])
      assert.deepEqual(tracker.interruption(false),report('FAIL',0,0,0))
  }
})
