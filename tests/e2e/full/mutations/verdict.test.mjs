import assert from 'node:assert/strict'
import test from 'node:test'
import { parseNode, parseRust, select, verdict } from './verdict.mjs'

// These tiny reporter transcripts exercise the classifier. Only run.mjs may
// issue evidence for a product mutation, using real child processes.
function rust(failed = '', message = 'assertion failed: order.is_empty()') {
  const tests = ['ordering','sibling']
  const status = failed ? 'FAILED' : 'ok'
  const rows = tests.map(name=>'test '+name+' ... '+(name===failed?'FAILED':'ok'))
  if (failed) rows.push('failures:', '---- '+failed+' stdout ----',
    "thread '"+failed+"' panicked at src/lib.rs:10:7:", message, 'failures:', '    '+failed)
  rows.push('test result: '+status+'. '+(failed?'1 passed; 1 failed;':'2 passed; 0 failed;')+' 0 ignored;')
  return {exit:failed?101:0,testFailure:101,...parseRust(rows.join('\n'))}
}
function tap(code = '',extra = '') {
  const log = [
    'TAP version 13', (code?'not ':'')+'ok 1 - ordering',
    ...(code?['  ---',"  code: '"+code+"'",'  ...']:[]),
    'ok 2 - sibling','1..2','# tests 2','# pass '+(code?1:2),'# fail '+(code?1:0),
    '# cancelled 0','# skipped 0','# todo 0',extra,
  ].join('\n')
  return {exit:code?1:0,testFailure:1,...parseNode(log)}
}
const status = (mutant,before=rust(),after=rust(),target='ordering')=>verdict(before,mutant,after,target).status

test('only the specified assertion counts, including the expected error path',()=>{
  assert.equal(status(rust('ordering')),'KILLED')
  assert.equal(status(rust('ordering','called `Result::unwrap_err()` on an `Ok` value: 42')),'KILLED')
  assert.equal(status(tap('ERR_ASSERTION'),tap(),tap()),'KILLED')
  assert.equal(status(rust()),'SURVIVED')
  assert.equal(status(tap(),tap(),tap()),'SURVIVED')
  assert.equal(status(rust('sibling')),'INVALID')
  assert.equal(status(rust('ordering','called `Option::unwrap()` on a `None` value')),'INVALID')
  assert.equal(status(tap('ERR_MODULE_NOT_FOUND'),tap(),tap()),'INVALID')
})

test('a crash, build failure, skipped task or incomplete inventory gives no credit',()=>{
  const failed = rust('ordering')
  const changed = rust('ordering')
  changed.rows[1].name='another'
  for (const run of [changed,{...failed,exit:0},{...failed,exit:1},
    {...failed,signal:'SIGABRT'},{...failed,error:'ETIMEDOUT'},
    {...failed,...parseRust('error[E0308]: mismatched types')},
    {...failed,...parseRust('test result: ok. 0 passed; 0 failed; 0 ignored;')},
    {...failed,...parseRust('test ordering ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 1 ignored;')},
    tap('ERR_ASSERTION','# skipped 1'),tap('ERR_ASSERTION','# tests 2')])
    assert.equal(status(run),'INVALID')
  assert.equal(status(failed,rust('sibling')),'INVALID')
  assert.equal(status(failed,rust(),rust('sibling')),'INVALID')
  assert.equal(status(failed,rust(),rust(),'missing'),'INVALID')
  assert.equal(status(failed,rust(),rust(),'ing'),'INVALID')
})

test('selection covers every verified defect once and separates suites',()=>{
  const killed = (id,suite,...kills)=>({id,suite,status:'KILLED',kills})
  const rows = [killed('a','one','first','second'),killed('b','one','second'),
    killed('c','two','second'),{id:'d',status:'SURVIVED'},{id:'e',status:'INVALID'}]
  assert.deepEqual(select(rows),[
    {test:'one / second',detected:['a','b']},
    {test:'two / second',detected:['c']},
  ])
})
