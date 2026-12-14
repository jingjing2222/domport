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
import { parseNode,verdict } from './verdict.mjs'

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
  const check=(change=()=>{},target='ordering')=>{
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
    return verdict(clean,parsed,clean,target,'missing-throws').status
  }
  assert.equal(check(),'KILLED')
  assert.equal(check(undefined,'order'),'INVALID')
  for(const change of [
    f=>{ f.lines[0]="  failureType: 'testTimeoutFailure'" },
    f=>{ f.lines[1]="  error: 'Unexpected exception.'" },
    f=>{ f.lines[1]="  error: 'Missing expected exception. custom message'" },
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
