// Reconstruct every changed blob and tree from the archived patch, check
// the raw transcripts, then derive the verdicts and shortlist independently.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseJUnit, parseNode, parseRust, parseSwift, parseUIKit, select, verdict, startupTarget, startupEvidence, startupBuilds } from './verdict.mjs'

import { batches,checkOnly } from './isolate.mjs'
import { verifyRollover } from './ime-evidence.mjs'

const {values:{out,sha,progress,instruments,isolate,uikit,ime}}=parseArgs({options:{out:{type:'string'},sha:{type:'string'},progress:{type:'boolean'},instruments:{type:'boolean'},isolate:{type:'boolean'},uikit:{type:'boolean'},ime:{type:'boolean'}}})
assert([uikit,ime,instruments].filter(Boolean).length<=1, 'Select one catalog at a time')
const catalog=ime?'ime.mjs':uikit?'uikit.mjs':instruments?'instruments.mjs':'catalog.mjs'
const {cases,suites}=await import('./'+catalog)
assert(isAbsolute(out) && /^[a-f0-9]{40}$/.test(sha))
const root=fileURLToPath(new URL('../../../../',import.meta.url))
const read=name=>readFileSync(join(out,name),'utf8')
const json=name=>JSON.parse(read(name+'.json'))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const plan=json('plan')
assert.deepEqual(plan,{sha,...(isolate ? {isolate} : {}),total:cases.length,cases,commands:Object.fromEntries(
  [...new Set(cases.map(c=>c.suite))].map(key=>[key,suites[key].command]))},'Expected the complete catalog with no filters')
const summary=progress && !existsSync(join(out,'result.json')) ? null : json('result')
const results=[]
const temp=mkdtempSync(join(tmpdir(),'domport-mutation-audit-'))
const env={...process.env}
function git(args,input) {
  return execFileSync('git',args,{cwd:root,env,input,encoding:'utf8',maxBuffer:16<<20})
}

function report(suite,key,head=sha) {
  const record=json(key)
  assert.deepEqual(record.command,suite.command)
  assert.equal(record.log,key+'.log')
  const log=read(key+'.log')
  assert.equal(hash(log),record.sha256,key+' transcript digest changed')
  const parser=suite.group==='rust'?parseRust:suite.format==='swift'?parseSwift:parseNode
  const parsed=suite.uikit ? parseUIKit(log,json(key+'-xcresult'),record.native.simulator)
    : suite.format==='junit'?parseJUnit(json(key+'-junit'),suite.classes):parser(log)
  if (suite.startup) assert.deepEqual(record.native,startupEvidence(log,parsed,suite.command.at(-1),record.exit))
  if (suite.uikit) assert.equal(record.native.digest,hash(JSON.stringify(json(key+'-xcresult'))))
  if (suite.ime) {
    const fixture=hash(git(['show',sha+':tests/ime/assets/fixture.js']))
    const proof=verifyRollover(join(out,key+'-ime'),head,fixture)
    assert.deepEqual(record.native,proof.record)
    if (proof.failed) assert.notDeepEqual(proof.actual,proof.expected)
    else assert.deepEqual(proof.actual,proof.expected)
    assert.equal(record.exit,proof.failed?1:0)
  }
  assert.equal(record.complete,parsed.complete)
  assert.deepEqual(record.rows,parsed.rows.map(({name,ok,assertion})=>({name,ok,assertion})))
  assert.equal(record.testFailure,suite.group==='rust'?101:suite.uikit?65:1)
  assert(Date.parse(record.finished)>=Date.parse(record.started))
  // Derive the matching diagnostic from the sealed transcript. The compact
  // JSON rows intentionally do not carry a self-reported rejection reason.
  return {...record,rows:parsed.rows}
}

function checkPatch(item,row) {
  const {path,from,to,id}=item
  const original=git(['show',sha+':'+path])
  assert.equal(hash(original),row.beforeSource,id)
  assert.equal(original.split(from).length,2,id)
  const expected=original.replace(from,()=>to)
  const patch=read(id+'.patch')
  assert.equal(hash(patch),row.patch,id)
  assert.equal(hash(expected),row.mutantSource,id)
  git(['read-tree',sha])
  git(['apply','--cached','--whitespace=error','-'],patch)
  assert.equal(git(['diff','--cached','--no-renames','--name-only',sha]),path+'\n',id)
  assert.equal(git(['show',':'+path]),expected,id)
  assert.equal(git(['write-tree']).trim(),row.tree,id)
}

try {
  // No patch is applied to the working tree or the user's index. The
  // disposable objects stay separate from every real repository reference.
  const objects=git(['rev-parse','--path-format=absolute','--git-path','objects']).trim()
  env.GIT_INDEX_FILE=join(temp,'index')
  env.GIT_OBJECT_DIRECTORY=join(temp,'objects')
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES=objects
  mkdirSync(env.GIT_OBJECT_DIRECTORY)
  assert.equal(git(['show',sha+':tests/e2e/full/mutations/'+catalog]),
    readFileSync(new URL('./'+catalog,import.meta.url),'utf8'))
  for (const key of new Set(cases.map(c=>c.suite))) {
    if (!summary && !existsSync(join(out,key+'-checkpoint.json'))) break
    const discovery=isolate ? report(suites[key],key+'-inventory') : null
    const records=[]
    const mutants=cases.filter(c=>c.suite===key)
    for (const {suite,label,name,mutants:items} of batches(key,suites[key],mutants,discovery)) {
      const before=report(suite,label+'-before')
      const after=report(suite,label+'-after')
      checkOnly(before,name)
      checkOnly(after,name)
      if (discovery) assert(Date.parse(discovery.finished)<=Date.parse(before.started))
      for (const test of items) {
        const row=json(test.id+'-result')
        for (const name of ['id','suite','defect','test']) assert.equal(row[name],test[name])
        assert.equal(row.before,label+'-before')
        assert.equal(row.after,label+'-after')
        checkPatch(test,row)
        const mutant=report(suite,test.id,row.commit)
        if (suite.startup) {
          const {name}=startupTarget(suite.command.at(-1))
          assert.equal(test.path,'tests/bench-startup/android/src/main/kotlin/dev/domport/bench/'+name+'.kt')
          startupBuilds(before.native,mutant.native,after.native)
        }
        if (suite.ime) {
          assert.equal(before.native.device,after.native.device)
          assert.equal(before.native.device,mutant.native.device)
          assert.equal(before.native.code,after.native.code,'Restored Android bytecode changed')
          assert.notEqual(before.native.code,mutant.native.code,'APK contains unchanged Android bytecode')
          assert.notEqual(before.native.apk,mutant.native.apk)
        }
        checkOnly(mutant,name)
        assert(Date.parse(before.finished)<=Date.parse(mutant.started))
        assert(Date.parse(mutant.finished)<=Date.parse(after.started))
        assert.equal(row.expect,test.expect)
        const decision=verdict(before,mutant,after,test.test,test.expect)
        assert.equal(decision.status,'KILLED',test.id+' lacks a verified assertion failure')
        assert.deepEqual(row,{...row,...decision})
        records.push(row)
        results.push(row)
      }
    }
    assert.deepEqual(json(key+'-checkpoint'),{sha,complete:results.length,results:records})
    console.log('Verified',key,records.length)
  }
  if (summary) {
    assert.equal(summary.sha,sha)
    assert.equal(summary.isolate,isolate)
    assert.equal(summary.total,cases.length)
    assert.equal(summary.executed,cases.length)
    assert.equal(summary.results.length,cases.length)
    assert.deepEqual(summary.results,results)
    assert.deepEqual(summary.counts,{KILLED:cases.length,SURVIVED:0,INVALID:0})
    assert.deepEqual(summary.selected,select(results))
    assert.equal(summary.status,'PASS')
    console.log('PASS',sha,results.length,'verified mutations,',summary.selected.length,'selected tests')
  } else {
    console.log('INCOMPLETE',sha,results.length,'of',cases.length,'mutations verified')
    process.exitCode=2
  }
} finally {
  rmSync(temp,{recursive:true,force:true})
}
