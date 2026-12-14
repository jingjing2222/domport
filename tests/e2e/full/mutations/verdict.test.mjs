import assert from 'node:assert/strict'
import test from 'node:test'
import { parseNode, parseRust, parseSwift, parseUIKit, parseJUnit, select, verdict, startupEvidence, startupBuilds } from './verdict.mjs'

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync,spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertSource,beforeRustControls,restoreSource,only,batches,checkOnly } from './isolate.mjs'
import { suites } from './catalog.mjs'
import { suites as uiSuites } from './uikit.mjs'

import './format-checks.mjs'

test('an abandoned local fault restores only its own file before and after a private commit',t=>{
  const path='source.txt',shaText='valid\n'
  const temp=mkdtempSync(join(tmpdir(),'domport-recover-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:temp,encoding:'utf8',timeout:15000}).trim()
  const put=(file,text)=>writeFileSync(join(temp,file),text)
  const read=file=>readFileSync(join(temp,file),'utf8')
  const commit=message=>git('-c','user.name=Domport runner','-c','user.email=runner@localhost',
    'commit-tree',git('write-tree'),...(!message?[]:['-p',git('rev-parse','HEAD')]),'-m',message||'base')
  git('init','--quiet')
  put(path,shaText)
  put('other.txt','unrelated\n')
  git('add','--',path,'other.txt')
  const base=commit('')
  git('checkout','--quiet','--detach',base)
  put('other.txt','must remain\n')
  for(const stage of ['unstaged','staged','committed']){
    put(path,'mutated\n')
    if(stage!=='unstaged') git('add','--',path)
    if(stage==='committed') git('checkout','--quiet','--detach',commit('fault'))
    restoreSource(git,base,path)
    assert.equal(git('rev-parse','HEAD'),base)
    assert.equal(read(path),shaText)
    assert.equal(git('diff','--cached','--name-only'),'')
    assert.equal(read('other.txt'),'must remain\n')
  }
})

test('preflight rejects trailing blanks introduced at either mutation boundary',()=>{
  const edit={id:'remove-guard',from:'check() &&',to:''}
  // The replacement itself contains no whitespace. The preceding space
  // becomes trailing only when the source and mutation are joined.
  assert.throws(()=>assertSource('valid && check() &&\n  ready()',edit),/Trailing whitespace.*remove-guard/)
  assert.throws(()=>assertSource('valid && check() &&\r\n  ready()',edit),/Trailing whitespace/)
  assert.throws(()=>assertSource('if (check() && value)',{...edit,to:'true && \n  '}),/Trailing whitespace/)
  assert.throws(()=>assertSource('ready()\tcheck() &&',edit),/Trailing whitespace/)
  assertSource('valid && check() &&\n  ready()',{...edit,from:' check() &&'})
  assertSource('valid && check() && ready()',edit)
  assertSource('untouched \ncheck() && ready()',edit)
})

test('every declared fault has one unambiguous source location in this checkout', async()=>{
  const row={id:'contact-primary',from:'(target, active.primary)',to:'(target, true)'}
  assert.throws(()=>assertSource('(active.document, target, active.primary)',row),/Missing source for contact-primary/)
  assert.throws(()=>assertSource('aaa',{...row,from:'aa'}),/Non-unique source/)
  assert.throws(()=>assertSource(row.from,{...row,to:row.from}),/unchanged mutation/)
  for (const name of ['catalog','instruments','uikit','ime']) {
    const inventory=await import('./'+name+'.mjs')
    const inputs=new Map()
    for (const fault of inventory.cases) {
      assert(inventory.suites[fault.suite]?.command?.length, 'Unknown suite for '+fault.id)
      if (!inputs.has(fault.path)) inputs.set(fault.path,
        readFileSync(new URL('../../../../'+fault.path,import.meta.url),'utf8'))
      const source=inputs.get(fault.path)
      assertSource(source,fault)
      if (name==='instruments' && fault.path.endsWith('.rs')) {
        assert(beforeRustControls(source,fault.from),fault.id)
      }
    }
  }
})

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
    ...(code?['  ---',"  failureType: 'testCodeFailure'","  error: 'Expected ordering'",
      "  code: '"+code+"'","  name: 'AssertionError'",'  ...']:[]),
    'ok 2 - sibling','1..2','# tests 2','# pass '+(code?1:2),'# fail '+(code?1:0),
    '# cancelled 0','# skipped 0','# todo 0',extra,
  ].join('\n')
  return {exit:code?1:0,testFailure:1,...parseNode(log)}
}
const status = (mutant,before=rust(),after=rust(),target='ordering')=>verdict(before,mutant,after,target).status


test('a wrapped engine exception is not an assertion kill in a Node transcript',()=>{
  const verdictFor=lines=>{
    const log=['TAP version 13','not ok 1 - ordering','  ---',...lines,'  ...','ok 2 - sibling',
      '1..2','# tests 2','# pass 1','# fail 1','# cancelled 0','# skipped 0','# todo 0'].join('\n')
    return status({exit:1,testFailure:1,...parseNode(log)},tap(),tap())
  }
  const assertion=["  failureType: 'testCodeFailure'","  error: 'Mismatch'",
    "  code: 'ERR_ASSERTION'","  name: 'AssertionError'"]
  assert.equal(verdictFor([...assertion,'  actual:',"    name: 'collection'"]),'KILLED')
  for(const lines of [
    [...assertion,"  error: 'A different rejection'"],
    [...assertion,"  failureType: 'testTimeoutFailure'"],
    assertion.filter(line=>!line.startsWith('  error:')),
    [...assertion,'  actual:',"  error: 'not iterable'","  name: 'TypeError'","  operator: 'throws'"],
    [...assertion,"  name: 'ReferenceError'"],
    [...assertion,"  code: 'ERR_TEST_FAILURE'"],
    ["  name: 'Error'","  code: 'ERR_ASSERTION'"],
    ["  name: 'AssertionError'",'  expected:',"    code: 'ERR_ASSERTION'"],
    ["  code: 'ERR_ASSERTION_FOREIGN'","  name: 'AssertionError'"],
    ["  code: 'ERR_ASSERTION'"],
  ])assert.equal(verdictFor(lines),'INVALID')
})

test('Node distinguishes a missing check from an incidental TypeError with real TAP',()=>{
  const temp=mkdtempSync(join(tmpdir(),'domport-tap-'))
  try {
    const file=join(temp,'input.test.mjs')
    const run=(body,async=false)=>{
      writeFileSync(file,[
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        async ? "test('input',()=>assert.rejects(async()=>{"+body+"},/bad input/))" :
          "test('input',()=>assert.throws(()=>{"+body+"},/bad input/))",
      ].join('\n'))
      const env={...process.env}
      delete env.NODE_TEST_CONTEXT
      const execution=spawnSync(process.execPath,['--test','--test-reporter=tap',file],
        {encoding:'utf8',env,timeout:30000})
      assert.ifError(execution.error)
      const report=parseNode(execution.stdout)
      assert.equal(report.complete,true,execution.stderr)
      assert.equal(report.rows.length,1)
      return {exit:execution.status,signal:execution.signal,testFailure:1,...report}
    }
    const good="throw new Error('bad input')"
    const before=run(good)
    const missing=run('return true')
    const wrong=run("throw new TypeError('not iterable')")
    const mismatch=run("throw new Error('other failure')")
    const primitive=run("throw 'different'")
    const missingValue=run("throw undefined")
    const rejected=run("throw null",true)
    const fulfilled=run('return 0',true)
    const after=run(good)
    assert.equal(status(missing,before,after,'input'),'KILLED')
    assert.equal(status(wrong,before,after,'input'),'INVALID')
    assert.equal(verdict(before,missing,after,'input','missing-throws').status,'KILLED')
    assert.equal(status(mismatch,before,after,'input'),'INVALID')
    for(const result of [primitive,missingValue,rejected])
      assert.equal(status(result,before,after,'input'),'INVALID')
    assert.equal(status(fulfilled,before,after,'input'),'KILLED')
    assert.equal(verdict(before,mismatch,after,'input','missing-throws').status,'INVALID')
  } finally {rmSync(temp,{recursive:true,force:true})}
})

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


test('UIKit requires device, suite and test verdicts from the same simulator run',()=>{
  const log=[
    '◇ Test clip() started.',
    '✘ Test clip() recorded an issue at MountTests.swift:44:8: Expectation failed: found == 3',
    '✘ Test clip() failed after 0.1 seconds with 1 issue.',
    '✘ Test run with 1 test in 1 suite failed after 0.1 seconds with 1 issue.'
  ].join('\n')
  const device={deviceId:'test',modelName:'iPhone 17 Pro',platform:'iOS Simulator',
    architecture:'arm64',osBuildNumber:'23F77',osVersion:'26.5'}
  const row={nodeType:'Test Case',nodeIdentifier:'PaintOrderTests/clip()',result:'Failed'}
  const report={devices:[device],testNodes:[{children:[row]}]}
  assert.deepEqual(parseUIKit(log,report,'test'),{complete:true,rows:[{name:'clip()',ok:false,assertion:true}]})
  assert.equal(parseUIKit(log,report,'different').complete,false)
  for (const change of [
    {devices:[{...device,platform:'iOS'}]}, {devices:[{...device,osBuildNumber:'other'}]},
    {testNodes:[]}, {testNodes:[row,row]}, {testNodes:[{...row,result:'Passed'}]},
    {testNodes:[{...row,result:'Skipped'}]}, {testNodes:[{...row,nodeIdentifier:'Wrong/clip()'}]}
  ]) assert.equal(parseUIKit(log,{...report,...change},'test').complete,false)
  assert.equal(only(uiSuites.paint,'clip()').command.at(-1),'clip()')
  assert.throws(()=>only(uiSuites.paint,'clip.*'))
})

test('Swift requires a named expectation, a completed test and a final total',()=>{
  const sample=[
    '◇ Test clip() started.',
    '✘ Test clip() recorded an issue at MountTests.swift:44:8: Expectation failed: found == 3',
    '✘ Test clip() failed after 0.1 seconds with 1 issue.',
    '✘ Test run with 1 test in 0 suites failed after 0.1 seconds with 1 issue.',
  ].join('\n')
  assert.deepEqual(parseSwift(sample),{complete:true,rows:[{name:'clip()',ok:false,assertion:true}]})
  assert.equal(parseSwift(sample.replace('Expectation failed','Caught error')).rows[0].assertion,false)
  assert.equal(parseSwift(sample.replace('clip() started','other() started')).complete,false)
  assert.equal(parseSwift(sample.split('Test run')[0]).complete,false)
  assert.equal(parseSwift(sample+'\n'+sample).complete,false)
})

test('JUnit rejects absent, skipped and duplicate classes, and separates errors from assertions',()=>{
  const test={name:'clip',classname:'dev.domport.LayoutTest',failure:'java.lang.AssertionError'}
  const group={name:test.classname,tests:'1',failures:'1',skipped:'0',errors:'0',cases:[test]}
  const parse=(...suites)=>parseJUnit(suites,[group.name])
  assert.equal(parse(group).complete,true)
  assert.equal(parse(group).rows[0].assertion,true)
  assert.equal(parse({...group,cases:[{...test,failure:'java.lang.NullPointerException'}]}).rows[0].assertion,false)
  assert.equal(parse().complete,false)
  assert.equal(parse(group,group).complete,false)
  for (const patch of [{skipped:'1'},{errors:'1'},{tests:'2'},{failures:'0'},{cases:[{...test,invalid:true}]}])
    assert.equal(parse({...group,...patch}).complete,false)
})

test('focused runs use literal Node names and replace partial Rust filters',()=>{
  const name='submit [1] (A+B) costs $1.00 | route?'
  const filtered=only(suites.cli,name).command
  const pattern=new RegExp(filtered.at(-2).split('=')[1])
  assert.equal(filtered.at(-1),suites.cli.command.at(-1))
  assert(pattern.test(name))
  assert(!pattern.test(name+' 2'))
  assert(!pattern.test(name.replace('$','')))
  const test='cases::limits_and_retention'
  const quota=only(suites.quota,test).command
  assert.deepEqual(quota.slice(-6),['--test','isolation',test,'--','--test-threads=1','--exact'])
  assert.deepEqual(only(suites.ffi,'mount').command.slice(-5),['--lib','mount','--','--test-threads=1','--exact'])
  assert.throws(()=>only(suites.quota,'quota'))
})

test('focused native tests filter one method and check the resulting inventory',()=>{
  const swift=only(suites.swiftMount,'layoutFieldsRequireValidation()')
  const filter=new RegExp(swift.command.at(-1))
  assert(filter.test('Tests.Foo/layoutFieldsRequireValidation()'))
  assert(filter.test('Tests.Foo/layoutFieldsRequireValidation()/ContractTests.swift:144'))
  assert(!filter.test('Tests.Foo/extra_layoutFieldsRequireValidation()'))
  assert(!filter.test('Tests.Foo/layoutFieldsRequireValidationExtra()'))
  const method='dev.domport.MountTest.accepts'
  const kotlin=only(suites.kotlinMount,method)
  assert.deepEqual(kotlin.classes,['dev.domport.MountTest'])
  assert.deepEqual(kotlin.command.slice(-2),['--tests',method])
  assert.equal(kotlin.command.filter(a=>a==='--tests').length,1)
  assert.throws(()=>only(suites.kotlinMount,'dev.other.Foo.accepts'))
  assert.throws(()=>only(suites.kotlinMount,'dev.domport.MountTest.*'))
  assert.throws(()=>checkOnly({rows:[]},method))
  assert.throws(()=>checkOnly({rows:[{name:method},{name:method+'2'}]},method))
  assert.throws(()=>checkOnly({rows:[{name:method+'2'}]},method))
})

test('one passing discovery identifies the sole test for each isolated source fault',()=>{
  const rows=['submit twice','submit again'].map(name=>({ok:true,name}))
  const discovery={rows,complete:true,exit:0}
  const items=[{id:'a',test:'twice'},{id:'b',test:'again'},{id:'c',test:'submit twice'}]
  const focus=(group,report=discovery)=>batches('cli',suites.cli,group,report)
  assert.deepEqual(focus(items).map(b=>[b.label,b.name,b.mutants.map(m=>m.id)]),
    [['cli-only-0','submit twice',['a','c']],['cli-only-1','submit again',['b']]])
  assert.throws(()=>focus([{id:'a',test:'submit'}]))
  assert.throws(()=>focus([{id:'a',test:'undeclared'}]))
  for (const change of [{complete:false},{exit:1},{error:'timeout'},{signal:'SIGKILL'},{rows:[{name:'twice',ok:false}]}])
    assert.throws(()=>focus([items[0]],{...discovery,...change}))
})

test('a compiled startup contact fault needs the exact Gradle task, method, assertion and changed class',()=>{
  const filter='dev.domport.bench.TapSequenceTest.contact'
  const test='d'.repeat(64),code='c'.repeat(64)
  const run=report=>log=>startupEvidence(log,report,filter,1)
  const report={complete:true,rows:[{name:filter,ok:false,assertion:true}]}
  const proof=run(report)
  const log=['> Task :testReleaseUnitTest FAILED','TapSequenceTest > contact FAILED',
    '    java.lang.AssertionError at TapSequenceTest.kt:17','DP_STARTUP_TOUCH '+code+' '+test+' '+filter,
    "Execution failed for task ':testReleaseUnitTest'.",'BUILD FAILED in 3s'].join('\n')
  const observed=proof(log)
  const control={...observed,code:'0'.repeat(64)}
  assert.deepEqual(observed,{code,test,filter})
  startupBuilds(control,observed,control)
  for(const bad of [
    log.replace(' contact FAILED',' stale FAILED'),
    log.replace('AssertionError','NullPointerException'),
    log.replace('Test.kt:17','Test.kt:0'),
    log.replace('Test.kt:17','Other.kt:17'),
    log.replace('Test FAILED','Test FROM-CACHE'),
    log.replace('Test FAILED','Test UP-TO-DATE'),
    log.replace('BUILD FAILED','BUILD SUCCESSFUL'),
    log.replace('for task', 'for another task'),
    log.replace(code,'0'),log.replace(filter,filter+'X'),
    log+'\n> Task :compileReleaseKotlin FAILED',
    log+'\n'+log.split('\n')[3],
  ])assert.throws(()=>proof(bad))
  assert.throws(()=>run({...report,complete:false})(log))
  assert.throws(()=>run({...report,rows:[{...report.rows[0],assertion:false}]})(log))
  assert.throws(()=>startupEvidence(log,report,filter,0))
  assert.throws(()=>startupBuilds(control,control,control))
  assert.throws(()=>startupBuilds(control,observed,observed))
  assert.throws(()=>startupBuilds(control,{...observed,filter:filter+'2'},control))
  assert.throws(()=>startupBuilds(control,{...observed,test:code},control))
})
