import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { dirname, isAbsolute } from 'node:path'
import { mkdirSync } from 'node:fs'
import { startup } from '../../bench-startup/archive.mjs'

const {values}=parseArgs({options:{
  ...Object.fromEntries(['sha','stage','platform','out','base','head'].map(k=>[k,{type:'string'}])),
  physical:{type:'boolean'}
}})
assert(isAbsolute(values.out))
assert(['integration','w13','candidate','main'].includes(values.stage))
assert(['android','ios'].includes(values.platform))
assert.match(values.sha,/^[0-9a-f]{40}$/)
mkdirSync(dirname(values.out),{recursive:true})
const receipt=await startup({...values,onProgress:({cell,cells,rows})=>{
  console.log('Recorded startup cell '+(cell+1)+'/'+cells+' ('+rows+' trials)')
}})
console.log(receipt)
if(receipt.status!=='PASS')process.exitCode=receipt.status==='BLOCKED'?2:1
