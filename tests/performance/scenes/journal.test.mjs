import assert from 'node:assert/strict'
import { existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { digest } from '../../harness/evidence.mjs'
import { sceneProgress,trialJournal,verifyTrialJournal } from './journal.mjs'

test('partial scene journals preserve measured bytes and failures without crediting a cell',t=>{
  const root=mkdtempSync(join(tmpdir(),'domport-journal-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const sha='d'.repeat(40)
  const trials=['native','webview','domport'].map((host,n)=>({cell:39,index:12285+n,host}))
  const plan={sha,cell:39,trials}
  const a={sha,trial:trials[0],status:'FAIL',reason:'입력 누락'}
  const b={sha,trial:trials[1],status:'PASS',pixels:125}
  const fresh=()=>mkdtempSync(join(root,'cell-'))
  const dir=fresh()
  const file=join(dir,'trials.jsonl')
  const journal=trialJournal(dir,plan)
  journal.append(a)
  const one=journal.snapshot()
  journal.append(b)
  const raw=Buffer.from(JSON.stringify(a)+'\n'+JSON.stringify(b)+'\n')
  assert.deepEqual(readFileSync(file),raw)
  const receipt=journal.snapshot()
  assert.deepEqual(receipt,{cell:39,calibration:false,expected:3,count:2,failed:1,
    bytes:raw.length,sha256:digest(raw),acceptance:false})
  const verify=(record=receipt)=>verifyTrialJournal(dir,plan,record)
  assert.equal(verify(),2)
  assert.throws(()=>verify(one))
  for(const changes of [{acceptance:true},{count:2.5},{count:1},{expected:4},
    {failed:0},{calibration:true},{cell:40},{bytes:raw.length-1},{sha256:'0'.repeat(64)}])
    assert.throws(()=>verify({...receipt,...changes}))
  for(const change of [{sha:'e'.repeat(40)},{trial:{...a.trial,host:'webview'}},
    {trial:trials[1]}]) {
    const isolated=trialJournal(fresh(),plan)
    assert.throws(()=>isolated.append({...a,...change}))
    assert.equal(isolated.snapshot().count,0)
  }
  const rewrite=(from,to)=>Buffer.from(raw.toString().replace(from,to))
  for(const corrupted of [raw.subarray(0,-1),rewrite('125','126'),rewrite('webview','domport'),
    rewrite(sha,'e'.repeat(40)),Buffer.concat([raw,Buffer.from('\n')])]){
    writeFileSync(file,corrupted)
    assert.deepEqual(journal.snapshot(),receipt)
    assert.throws(()=>verify())
    // Updating a file checksum alone cannot repair a wrong document or order.
    if(!corrupted.equals(rewrite('125','126')))
      assert.throws(()=>verify({...receipt,bytes:corrupted.length,sha256:digest(corrupted)}))
  }
  rmSync(file)
  assert.throws(()=>verify())
})

test('interrupted scenes preserve completed failures and verify every attempted prefix',t=>{
  const root=mkdtempSync(join(tmpdir(),'domport-interrupted-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  let cell=0
  function fixture(calibration=false) {
    const dir=mkdtempSync(join(root,'cell-'))
    const sha='d'.repeat(40)
    const trials=['native','webview'].map((host,index)=>({cell,index,host}))
    const plan={sha,trials,calibration,cell:cell++}
    const journal=trialJournal(dir,plan)
    const pass={sha,trial:trials[0],status:'PASS'}
    const fail={...pass,status:'FAIL',reason:'Lost input'}
    const tracker=sceneProgress()
    tracker.track({dir,plan,journal})
    return {dir,file:join(dir,'trials.jsonl'),plan,journal,pass,fail,tracker}
  }
  function expect(tracker,status,details,unavailable=true) {
    const receipt=tracker.interrupted(unavailable)
    assert.equal(receipt.acceptance,false)
    assert.equal(receipt.status,status)
    const {partial}=receipt
    assert.deepEqual(partial && [partial.count,partial.failed,partial.verified],details)
  }
  expect(sceneProgress(),'BLOCKED')
  expect(sceneProgress(),'FAIL',undefined,false)
  const previous=fixture()
  previous.journal.append(previous.fail)
  previous.tracker.finish('FAIL')
  const next=fixture()
  previous.tracker.track(next)
  expect(previous.tracker,'FAIL')
  next.journal.append(next.pass)
  previous.tracker.finish('PASS')
  expect(previous.tracker,'FAIL')

  const calibration=fixture(true)
  calibration.journal.append(calibration.pass)
  assert.equal(calibration.tracker.interrupted(true).partial.calibration,true)
  calibration.tracker.finish()
  expect(calibration.tracker,'BLOCKED')

  for(const change of [{sha:'stale'},{status:'PENDING'}]) {
    const {journal,pass,file,tracker}=fixture()
    const rejected={...pass,...change}
    assert.throws(()=>journal.append(rejected))
    assert.throws(()=>journal.append(pass))
    assert.equal(readFileSync(file,'utf8'),JSON.stringify(rejected)+'\n')
    expect(tracker,'FAIL',[0,0,false])
  }
  const failed=fixture()
  failed.journal.append(failed.fail)
  expect(failed.tracker,'FAIL',[1,1,true])
  const valid=fixture()
  valid.journal.append(valid.pass)
  expect(valid.tracker,'BLOCKED',[1,0,true])
  expect(valid.tracker,'FAIL',[1,0,true],false)
  writeFileSync(valid.file,readFileSync(valid.file).subarray(0,-1))
  expect(valid.tracker,'FAIL',[1,0,false])

  const target=fixture()
  const alias=join(root,'alias')
  symlinkSync(target.dir,alias,'dir')
  assert.throws(()=>trialJournal(alias,target.plan).append(target.pass))
  assert(!existsSync(target.file))
  target.journal.append(target.pass)
  assert.throws(()=>verifyTrialJournal(alias,target.plan,target.journal.snapshot()))
})
