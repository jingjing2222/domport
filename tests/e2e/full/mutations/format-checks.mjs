// Keep detector runs independent of the catalog preflight. A mutated
// checkout intentionally no longer contains the searched-for literal.
// The full verdict tests import these checks on every clean run.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sourcePatch,beforeRustControls } from './isolate.mjs'
import { parseNode,verdict,startupEvidence,startupTarget,startupFamily,startupBuilds } from './verdict.mjs'

test('isolated and grouped patches retain full object IDs when the repository grows',t=>{
  const temp=mkdtempSync(join(tmpdir(),'domport-index-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:temp,encoding:'utf8',timeout:15000}).trim()
  git('init','--quiet')
  const path='source.txt'
  const put=value=>writeFileSync(join(temp,path),value)
  put('valid\n')
  git('add','--',path)
  put('defect\n')
  const [grouped,isolated]=['7','8'].map(length=>{
    git('config','--local','core.abbrev',length)
    return sourcePatch(temp,path)
  })
  assert.equal(grouped,isolated)
  const old=git('rev-parse',':'+path),next=git('hash-object','--',path)
  assert(grouped.includes('\nindex '+old+'..'+next+' '))
  assert(grouped.endsWith('\n-valid\n+defect\n'))
})

test('a missing-rejection mutation requires its own exact throws failure',()=>{
  const clean={exit:0,testFailure:1,...parseNode([
    'TAP version 13','ok 1 - ordering','ok 2 - sibling','1..2',
    '# tests 2','# pass 2','# fail 0','# cancelled 0','# skipped 0','# todo 0',''
  ].join('\n'))}
  const check=(change=()=>{},target='ordering',expect='missing-throws')=>{
    const fixture={
      lines:["  failureType: 'testCodeFailure'","  error: 'Missing expected exception.'",
        "  code: 'ERR_ASSERTION'","  name: 'AssertionError'","  operator: 'throws'"],
      tail:[], sibling:['ok 2 - sibling']
    }
    change(fixture)
    const {lines,tail,sibling}=fixture
    const count=sibling[0].startsWith('not ok')?2:1
    const log=['TAP version 13','not ok 1 - ordering','  ---',...lines,'  ...',...tail,...sibling,'1..2',
      '# tests 2','# pass '+(2-count),'# fail '+count,'# cancelled 0','# skipped 0','# todo 0',''].join('\r\n')
    const parsed={exit:1,testFailure:1,...parseNode(log)}
    return verdict(clean,parsed,clean,target,expect).status
  }
  assert.equal(check(),'KILLED')
  assert.equal(check(undefined,'order'),'INVALID')
  for(const change of [
    f=>{ f.lines[0]="  failureType: 'testTimeoutFailure'" },
    f=>{ f.lines[1]="  error: 'Unexpected exception.'" },
    f=>{ f.lines[1]="  error: 'Missing expected exception. custom message'" },
    f=>{ f.lines[1]="  error: 'Missing expected exception (AssertionError).'" },
    f=>{ f.lines[1]="  error: 'Missing expected exception: custom message'" },
    f=>{ f.lines[0]="  failureType: 'testCodeFailureExtra'" },
    f=>{ f.lines[4]="  operator: 'strictEqual'" },
    f=>{ f.lines.push(f.lines[1]) },
    f=>{ f.lines.push(f.lines[4]) },
    f=>{ f.tail.push(f.lines.splice(1,1)[0]) },
    // Moving the operator leaves the required message inside the block.
    // That isolates the field boundary from the error-count check.
    f=>{ f.tail.push(f.lines.splice(4,1)[0]) },
    f=>{ f.lines.push('  expected:','  '+f.lines.splice(1,1)[0]) },
    f=>{ f.lines.push('  stack: |-','    '+f.lines.splice(1,1)[0]) },
    f=>{ f.sibling.push('  ---',f.lines.splice(1,1)[0],'  ...') },
    f=>{ f.sibling=['not ok 2 - sibling','  ---',"  name: 'TypeError'","  code: 'ERR_INVALID_ARG_TYPE'",'  ...'] }
  ])assert.equal(check(change),'INVALID',String(change))
  const rejection=f=>{
    f.lines[1]="  error: 'Missing expected rejection.'"
    f.lines[4]="  operator: 'rejects'"
  }
  const asyncCheck=(alter=()=>{},target='ordering')=>check(f=>{
    rejection(f)
    alter(f)
  },target,'missing-rejection')
  assert.equal(asyncCheck(),'KILLED')
  assert.equal(check(rejection),'INVALID')
  assert.equal(check(undefined,'ordering','missing-rejection'),'INVALID')
  assert.equal(asyncCheck(undefined,'order'),'INVALID')
  for(const change of [
    f=>{ f.lines[1]="  error: 'Missing expected rejection: custom message'" },
    f=>{ f.lines[1]="  error: 'Missing expected exception.'" },
    f=>{ f.lines[4]="  operator: 'throws'" },
    f=>{ f.lines[4]="  operator: 'strictEqual'" },
    f=>{ f.lines.push("  actual: 'unrelated'") },
    f=>{ f.lines.push(f.lines[4]) },
    f=>{ f.tail.push(f.lines.splice(1,1)[0]) },
    f=>{ f.lines.push("  stack: |-","    "+f.lines.splice(1,1)[0]) },
    f=>{ f.sibling=['not ok 2 - sibling','  ---',"  name: 'TypeError'","  code: 'ERR_INVALID_ARG_TYPE'",'  ...'] },
    f=>{
      f.sibling=['not ok 2 - sibling','  ---',...f.lines,'  ...']
      f.lines[1]="  error: 'some other failure'"
      f.lines[4]="  operator: 'strictEqual'"
    }
  ])assert.equal(asyncCheck(change),'INVALID',String(change))
  assert.equal(verdict(clean,clean,clean,'ordering','unknown').status,'INVALID')
})

test('only the failing test diagnostic block can identify a Node assertion',()=>{
  const code="  code: 'ERR_ASSERTION'",name="  name: 'AssertionError'"
  const open='  ---',end='  ...'
  const check=body=>{
    const framed=body.flatMap((line,i)=>line===open && i===0
      ?[line,"  failureType: 'testCodeFailure'","  error: 'Mismatch'"]:[line])
    const transcript=['TAP version 13','not ok 1 - ordering',...framed,
      'ok 2 - sibling','1..2','# tests 2','# pass 1','# fail 1','# cancelled 0','# skipped 0','# todo 0'].join('\n')
    const result=parseNode(transcript)
    assert.equal(result.complete,true)
    assert.deepEqual(result.rows.map(r=>[r.name,r.ok]),[['ordering',false],['sibling',true]])
    return result.rows[0].assertion
  }
  assert.equal(check([open,code,name,'  expected:',"    code: 'WRONG'","    name: 'TypeError'",end]),true)
  for (const lines of [
    [open,end,code,name],
    [open,code,name],
    [code,name,end],
    [open,code,open,name,end],
    [open,code,name,end,end],
    [open,code,code,name,end],
    [open,code,name,name,end],
    [open,code,name,"  error: 'Another error'",end],
    [open,code,name,"  failureType: 'testCodeFailure'",end],
    [open,"  code: 'ERR_ASSERTION' suffix",name,end],
    [open,code,"  name: 'AssertionError\"",end],
  ])assert.equal(check(lines),false)
})

test('a Node assertion belongs to a failed test with a single direct error message',()=>{
  const failure="  failureType: 'testCodeFailure'"
  const error="  error: 'field: rejected'"
  const code="  code: 'ERR_ASSERTION'",name="  name: 'AssertionError'"
  const failed=(fields,result='not ok')=>{
    const count=Number(result==='not ok')
    const log=['TAP version 13',result+' 1 - check','  ---',...fields,'  ...','1..1',
      '# tests 1','# pass '+(1-count),'# fail '+count,'# cancelled 0','# skipped 0','# todo 0',''].join('\n')
    const parsed=parseNode(log)
    assert.equal(parsed.complete,true)
    return parsed.rows[0].assertion
  }
  const direct=[failure,error,code,name]
  assert.equal(failed(direct),true)
  assert.equal(failed([failure,'  error: |-','    detail: a:b',code,name]),true)
  assert.equal(failed([failure,error,code,name,'  expected:',"    error: 'result'"]),true)
  assert.equal(failed([failure,'  error: |-','     first','     second',code,name]),true)
  assert.equal(failed([failure,'  error: |-','    ','       detail',code,name]),true)
  const match=(kind,text)=>[failure,"  error: '"+text+"'",code,name,"  operator: '"+kind+"'"]
  const sync=match('throws','Missing expected exception.')
  const rejection=match('rejects','Missing expected rejection.')
  assert.equal(failed(sync),true)
  const typed=match('throws','Missing expected exception (AssertionError).')
  assert.equal(failed(typed),true)
  assert.equal(failed(match('throws','Missing expected exception (AssertionError): altered')),true)
  assert.equal(failed([failure,'  error: "Missing expected exception (AssertionError)."',
    code,name,"  operator: 'throws'"]),true)
  assert.equal(failed(rejection),true)
  assert.equal(failed(match('throws','Missing expected exception: custom')),true)
  assert.equal(failed(match('rejects','Missing expected rejection: custom')),true)
  assert.equal(failed([failure,`  error: "Missing expected exception: status = 'ok'"`,
    code,name,"  operator: 'throws'"]),true)
  assert.equal(failed([failure,`  error: "Missing expected rejection: status = 'ok'"`,
    code,name,"  operator: 'rejects'"]),true)
  assert.equal(failed([...direct,'  actual: 2',"  operator: 'strictEqual'"]),true)
  assert.equal(failed(direct,'ok'),false)
  for(const lines of [
    [failure,code,name],
    [failure,error,code,name,error],
    [failure,error,code,name,'  error:'],
    [failure,code,name,"  error: ''"],
    [failure,code,name,'  error: ""'],
    [failure,code,name,'  error: '],
    [failure,'  error: |-',code,name],
    [failure,code,name,'  error: >-'],
    [failure,code,name,'  error: |-','    '],
    [failure,'  error: |-','    ','  stack: |-','    location',code,name],
    [failure,`  error: "Missing expected exception.'`,code,name,"  operator: 'throws'"],
    [failure,`  error: "Missing expected rejection.'`,code,name,"  operator: 'rejects'"],
    [...sync,'  actual: ~'],
    [...typed,'  actual: ~'],
    [...typed,'  error: nested'],
    [failure,`  error: "Missing expected exception (AssertionError).'`,code,name,"  operator: 'throws'"],
    match('throws','Missing expected exception (Error).'),
    match('throws','Missing expected exception (AssertionError)X'),
    match('throws','Missing expected exception (AssertionError). detail'),
    match('throws','Missing expected exception (AssertionError): '),
    match('rejects','Missing expected exception (AssertionError).'),
    [...rejection,"  actual: ''"],
    [...direct,"  operator: 'throws'"],
    [...direct,"  operator: 'rejects'"],
    match('throws','Missing expected rejection.'),
    match('rejects','Missing expected exception.'),
    match('throws','Missing expected exception. extra'),
    match('rejects','Missing expected rejection. extra'),
    [error,code,name],
    ["  failureType: 'hookFailed'",error,code,name],
    [...direct,'  name:'],
    [...direct,'  code:'],
    [...direct,'  failureType:']
  ])assert.equal(failed(lines),false)
})

test('Rust diagnostics stop at the first test or test module',()=>{
  const production='fn capture() {}'
  const check='fn rejects_missing_headers() {}'
  for (const marker of ['#[test]','#[cfg(test)]','#[ cfg ( test ) ]','#[ test ]']) {
    const source=production+marker+'\n'+check+'\n#[cfg(test)] mod more {}'
    assert.equal(beforeRustControls(source,production),true)
    for (const from of [marker,check,production+'#','fn missing']) {
      assert.equal(beforeRustControls(source,from),false)
    }
    assert.equal(beforeRustControls(marker+check,check),false)
    assert.equal(beforeRustControls(production+marker+check,production),true)
  }
  assert.equal(beforeRustControls(production,production),false)
  assert.equal(beforeRustControls(production+'#[test]'+check,check),false)
})

test('a Gradle test failure may show its start before publishing the failed outcome',()=>{
  const task='> Task :testReleaseUnitTest', failed=task+' FAILED'
  const filter='dev.domport.bench.FrameTimelineTest.deltas'
  const code='2'.repeat(64),test='3'.repeat(64)
  const marker=['DP_STARTUP_FRAME',code,test,filter].join(' ')
  const trace=['FrameTimelineTest > deltas FAILED','    java.lang.AssertionError at FrameTimelineTest.kt:38']
  const end=["Execution failed for task ':testReleaseUnitTest'.",'BUILD FAILED in 43s']
  const report={complete:true,rows:[{name:filter,ok:false,assertion:true}]}
  const check=lines=>startupEvidence(lines.join('\n'),report,filter,1)
  const compact=[failed,...trace,marker,...end]
  const expanded=[task,'',...trace,'',failed,'41 actionable tasks: 4 executed, 37 up-to-date',marker,...end]
  assert.deepEqual(check(compact),{code,test,filter})
  assert.deepEqual(check(expanded),check(compact))
  assert.deepEqual(startupEvidence(expanded.join('\r\n'),report,filter,1),check(compact))
  for(const duration of ['107ms','23s','1m','1m 32s'])
    assert.deepEqual(check([...compact.slice(0,-1),'BUILD FAILED in '+duration]),check(compact))
  for(const lines of [
    [...compact.slice(0,-1),'BUILD FAILED in '],
    [...compact.slice(0,-1),'BUILD FAILED in 3s (previous task)'],
    [...compact.slice(0,-1),'BUILD FAILED in 0.5'],
    [task+'\tFROM-CACHE',...compact], ['  '+task,...compact],
    [failed,marker,...trace,...end],
    [failed,'> Task :lintRelease UP-TO-DATE',...trace,marker,...end],
    ['>  Task :testReleaseUnitTest FROM-CACHE',...compact],
    [failed,...trace,'    java.lang.AssertionError at FrameTimelineTest.kt:39',marker,...end],
    [task,...compact], [task,...trace,marker,...end], [task,...expanded],
    [failed,...trace,task,marker,...end], [task,...trace,failed,failed,marker,...end],
    [task+' FROM-CACHE',...trace,failed,marker,...end],
    [task+' UP-TO-DATE',...trace,failed,marker,...end],
    [task,'> Task :otherTest',...trace,failed,marker,...end],
    [task,...trace,marker,failed,...end], [...trace,task,failed,marker,...end],
    [task,...trace,task+' SKIPPED',marker,...end], [...expanded,'  '+task+' FAILED'],
    [task,...trace,failed,marker,...end,'> Task :otherTest FAILED'],
    [task,...trace,failed,marker,...end,'BUILD SUCCESSFUL in 9s']
  ])assert.throws(()=>check(lines),assert.AssertionError)
  const success={complete:true,rows:[{name:filter,ok:true}]}
  const pass=[task,marker,'BUILD SUCCESSFUL in 2s']
  assert.deepEqual(startupEvidence(pass.join('\n'),success,filter,0),{code,test,filter})
  for(const bad of [[task,...pass],[failed,...pass],[...pass,failed]])
    assert.throws(()=>startupEvidence(bad.join('\n'),success,filter,0),assert.AssertionError)
})

test('offline startup mutations bind the JUnit owner, marker and compiled class family',()=>{
  const task='> Task :testReleaseUnitTest'
  const owner='dev.domport.bench.FrameTimelineTest'
  const filter=owner+'.countsFrames'
  const code='2'.repeat(64), control='3'.repeat(64), source='4'.repeat(64)
  const other='dev.domport.bench.TapSequenceTest'
  const label='DP_STARTUP_FRAME'
  const row={name:filter,ok:false,assertion:true}
  const report={complete:true,rows:[row]}
  const marker=[label,code,source,filter].join(' ')
  const log=[task+' FAILED','FrameTimelineTest > countsFrames FAILED',
    '    java.lang.AssertionError at FrameTimelineTest.kt:18',marker,
    "Execution failed for task ':testReleaseUnitTest'.",'BUILD FAILED in 3s'].join('\n')
  assert.deepEqual(startupTarget(filter),{name:'FrameTimeline',owner,marker:label})
  assert.deepEqual(startupTarget(other),{name:'TapSequence',owner:other,marker:'DP_STARTUP_TOUCH'})
  const reject=(body,results=report,selection=filter)=>assert.throws(
    ()=>startupEvidence(body,results,selection,1),assert.AssertionError)
  const observed=startupEvidence(log,report,filter,1)
  const goodLog=[task,[label,control,source,filter].join(' '),'BUILD SUCCESSFUL in 2s'].join('\n')
  const ok={complete:true,rows:[{...row,ok:true}]}
  const restored=startupEvidence(goodLog,ok,filter,0)
  startupBuilds(restored,observed,restored)
  for (const attr of ['test','filter']) {
    const corrupted={...observed,[attr]:control}
    assert.throws(()=>startupBuilds(restored,corrupted,restored))
  }
  assert.throws(()=>startupBuilds(restored,restored,restored))
  assert.throws(()=>startupBuilds(restored,observed,observed))
  for(const s of [filter+'.more',owner+'.*',owner+'Other',owner+'.',owner+'$Nested.bad',
    'dev.domport.bench.UnknownTest.method','another.bench.FrameTimelineTest'])assert.throws(()=>startupTarget(s))
  for(const bad of [log.replace(label,'DP_STARTUP_TOUCH'),log.replace('FrameTimelineTest >','TapSequenceTest >'),
    log.replace('FrameTimelineTest.kt','TapSequenceTest.kt'),log.replace('FrameTimelineTest.kt','FrameTimelineTest.ktx'),
    log.replace('Test.kt:18','Test.kt:0'),log.replace('AssertionError','IllegalStateException'),
    log.replace(filter,other+'.countsFrames'),log.replace(' countsFrames FAILED',' oldMethod FAILED'),
    log.replace(task+' FAILED',task+' FROM-CACHE'),log.replace(task+' FAILED',task+' UP-TO-DATE'),
    log+'\n'+marker.replace(label,'DP_STARTUP_TOUCH'),
    log+'\nTapSequenceTest > stale FAILED\n    java.lang.AssertionError at TapSequenceTest.kt:33']) reject(bad)
  reject(log,{...report,rows:[row,row]})
  reject(log,{...report,rows:[row,{...row,ok:true,name:other+'.countsFrames'}]})
  reject(log,{...report,rows:[row,{...row,ok:true,name:owner+'.extra'}]})
  reject(log.replace(filter,owner),{...report,rows:[row,{...row,ok:true,name:other+'.extra'}]},owner)
  const classes=['FrameTimeline$State.class','FrameTimelineTest.class','FrameTimelineTest$1.class',
    'FrameTimeline.class','FrameTimelineTest$2.kt','FrameTimelineExtra.class','TapSequence.class']
  assert.deepEqual(startupFamily(classes,'FrameTimeline'),['FrameTimeline$State.class','FrameTimeline.class'])
  assert.deepEqual(startupFamily(classes,'FrameTimelineTest'),['FrameTimelineTest$1.class','FrameTimelineTest.class'])
  assert.throws(()=>startupFamily(['TapSequence$State.class'],'TapSequence'))
  assert.deepEqual(startupFamily(classes.toReversed(),'FrameTimeline'),startupFamily(classes,'FrameTimeline'))
})
