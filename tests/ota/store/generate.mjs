import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withBuild } from '../pack/fixture.mjs'
import { approveRollback, publicKeyBytes } from '../../../packages/ota/index.js'
import { seal,unseal } from '../../../packages/ota/format.js'

export async function generate(dir) {
  const put=(name,bytes)=>writeFile(join(dir,name),bytes,{flag:'wx'})
  await withBuild(async ctx=>{
    const release=async (version,extra={},host=ctx.host)=>{
      await ctx.put('version.js','globalThis.executions = (globalThis.executions || 0) + 1; globalThis.revision = '+version+';')
      await ctx.put('lazy.js','globalThis.lazyRevision='+version+';')
      await ctx.put('index.html','<!doctype html><meta charset="UTF-8"><title>Catalog</title>'+
        '<h1>Catalog '+version+'</h1><script src="version.js"></script><img src="tile.svg?v=1">')
      return ctx.build({host,release:{...ctx.release,version,...extra}})
    }
    await put('signing.pub',publicKeyBytes(ctx.publicKey))
    await put('approval.pub',publicKeyBytes(ctx.rollback.publicKey))
    await ctx.put('data.bin',Buffer.alloc(130050,19))
    await ctx.put('경로/한글.txt','안녕하세요')
    const all=new Map()
    for (const n of [1,2,3,4,5,6]) {
      const made=await release(n)
      await put(n+'.dpk',made.bytes)
      all.set(n,made)
    }
    for (const n of [11,12]) {
      await put(n+'.dpk',(await release(n,{schema:{readMin:1,readMax:2,write:1}})).bytes)
    }
    await put('13.dpk',(await release(13,{schema:{readMin:1,readMax:2,write:2}})).bytes)
    await put('schema.dpk',(await release(7,{schema:{readMin:1,readMax:2,write:2}})).bytes)
    const feature={id:'domport.haptics',major:1,minMinor:0,methods:[1],required:true}
    await put('required.dpk',(await release(8,{requires:{format:1,features:[feature]}})).bytes)
    feature.required=false
    await put('optional.dpk',(await release(9,{requires:{format:1,features:[feature]}})).bytes)
    await put('upgrade.dpk',(await release(10,{abi:2},{...ctx.host,abi:2})).bytes)
    const now=Math.floor(Date.now()/1000)
    const permission=(notBefore,expires)=>approveRollback(all.get(3),all.get(2),
      {privateKey:ctx.rollback.privateKey,notBefore,expires})
    await put('rollback.dpr',permission(now-100,now+86400))
    await put('expired.dpr',permission(now-200,now-100))
    const bytes=all.get(2).bytes
    const {value,payload}=unseal('DPK1',bytes,ctx.publicKey,true)
    const invalid={
      traverse:m=>m.files[0].path='../escape',
      query:m=>m.files[0].queries.push('?/api#outside'),
      unknown:m=>m.grants=['*'],
      duplicate:m=>m.files[1].path=m.files[0].path,
      mime:m=>m.files[0].mime='text/html; charset=utf-8',
      cookie:m=>m.files[0].headers=[['set-cookie','privileged=true']],
      origin:m=>m.origin='https://rogue.test',
      channel:m=>m.channel='other',
      path:m=>m.mount='/admin/',
      falsified:m=>m.files[0].sha256='7'.repeat(64),
      equivocation:m=>m.files[0].headers=[['vary','accept']],
    }
    for (const [label,change] of Object.entries(invalid)) {
      const raw=structuredClone(value)
      change(raw)
      await put(label+'.dpk',Buffer.concat([seal('DPK1',raw,ctx.privateKey),bytes.subarray(payload)]))
    }
  })
}
if (process.argv[1]===fileURLToPath(import.meta.url)) await generate(process.argv[2])
