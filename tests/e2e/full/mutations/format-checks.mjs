// Keep detector runs independent of the catalog preflight. A mutated
// checkout intentionally no longer contains the searched-for literal.
// The full verdict tests import these checks on every clean run.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sourcePatch } from './isolate.mjs'
import { parseNode } from './verdict.mjs'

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

test('only the failing test diagnostic block can identify a Node assertion',()=>{
  const code="  code: 'ERR_ASSERTION'",name="  name: 'AssertionError'"
  const open='  ---',end='  ...'
  const check=body=>{
    const transcript=['TAP version 13','not ok 1 - ordering',...body,
      'ok 2 - sibling','1..2','# tests 2','# pass 1','# fail 1','# cancelled 0','# skipped 0','# todo 0'].join('\n')
    const result=parseNode(transcript)
    assert.equal(result.complete,true)
    assert.deepEqual(result.rows.map(r=>[r.name,r.ok]),[['ordering',false],['sibling',true]])
    return result.rows[0].assertion
  }
  assert.equal(check([open,code,name,'  expected:',"    code: 'WRONG'","    name: 'TypeError'",end]),true)
  for (const lines of [
    [open,'  error: boom',end,code,name],
    [open,code,name],
    [code,name,end],
    [open,code,open,name,end],
    [open,code,name,end,end],
    [open,code,code,name,end],
    [open,code,name,name,end],
    [open,"  code: 'ERR_ASSERTION' suffix",name,end],
    [open,code,"  name: 'AssertionError\"",end],
  ])assert.equal(check(lines),false)
})
