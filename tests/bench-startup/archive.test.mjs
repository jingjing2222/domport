import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { digest } from '../harness/evidence.mjs'
import { verifyAndroidRows, startup, validateStartup } from './archive.mjs'

test('raw Android capture and archived cells must agree row for row including any failure',()=>{
  const out=mkdtempSync(join(tmpdir(),'startup-capture-'))
  try {
    const path='android-trials.jsonl'
    const rows=[{trial:{index:2},status:'PASS',memory:{children:[750]}},
      {trial:{index:3},status:'FAIL',reason:'missing tap'}]
    const set=text=>{
      writeFileSync(join(out,path),text)
      return {android:{path,sha256:digest(Buffer.from(text))}}
    }
    const lines=rows.map(r=>JSON.stringify(r)+'\n')
    const receipt=set(lines.join(''))
    assert.equal(verifyAndroidRows(out,receipt,rows),rows)
    for(const mutated of [rows.slice(0,1),rows.toReversed(),[rows[0],{...rows[1],status:'PASS'}],
      [{...rows[0],memory:{children:[]}},rows[1]]])
      assert.throws(()=>verifyAndroidRows(out,receipt,mutated))
    for(const altered of [lines[0],lines.join('')+lines[1],lines.join('').trimEnd(),lines.join('\n')]){
      const substitute=set(altered)
      assert.throws(()=>verifyAndroidRows(out,receipt,rows))
      assert.throws(()=>verifyAndroidRows(out,substitute,rows))
    }
  } finally {rmSync(out,{recursive:true,force:true})}
})

test('a rehearsal can never be promoted by using a full-stage flag or relabeling a result', async()=>{
  for(const stage of ['w13','candidate','main'])for(const platform of ['android','ios']){
    const request={stage,platform,sha:'f'.repeat(40),physical:false}
    await assert.rejects(startup(request),/requires physical hardware/)
    assert.throws(()=>validateStartup('/no-startup-archive',request),assert.AssertionError)
  }
})
