import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:https'
import {
  approveRollback, checkTransition, deployment, signChannel, verifyChannel, verifyRollback,
} from '../../../packages/ota/index.js'
import { identity, withBuild } from './fixture.mjs'

function read(port,ca,path,headers={},method='GET') {
  return new Promise((resolve,reject)=>{
    const q=request({hostname:'127.0.0.1',port,path,headers,ca,method,agent:false,timeout:8000},res=>{
      const items=[]
      res.on('error',reject).on('data',data=>items.push(data)).on('end',()=>resolve({
        status:res.statusCode,headers:res.headers,body:Buffer.concat(items),
      }))
    })
    q.on('error',reject).on('timeout',()=>q.destroy(new Error('TLS timeout')))
    q.end()
  })
}

test('immutable verified deployment, TLS pin, revalidation, resume, atomic channel and authorized rollback', ()=>
  withBuild(async ctx=>{
    const {tls,ca}=await identity(ctx.directory)
    let now=200000
    const config={tls,publicKey:ctx.publicKey,rollbackKey:ctx.rollback.publicKey,host:ctx.host,
      clock:()=>now}
    const {server,publish}=deployment(config)
    const one=await ctx.build()
    const two=await ctx.build({release:{...ctx.release,version:2}})
    assert.throws(()=>signChannel({...one,sha256:two.sha256},ctx),/identity/)
    const first=signChannel(one,ctx)
    const second=signChannel(two,ctx)
    assert.throws(()=>publish(one.bytes,second),/mismatch/)
    const channel=publish(one.bytes,first)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const client=(...args)=>read(server.address().port,ca,...args)
    try {
      await assert.rejects(read(server.address().port,undefined,channel.path),/cert|issuer|verify/i)
      const announced=await client(channel.path)
      assert.equal(announced.status,200)
      assert.deepEqual(announced.body,first)
      assert.equal(verifyChannel(announced.body,ctx).sha256,one.sha256)
      const etag=announced.headers.etag
      const cached=await client(channel.path,{'if-none-match':etag})
      assert.equal(cached.status,304)
      assert.equal(cached.body.length,0)
      const {resource}=channel
      const initial=await client(resource,{range:'bytes=0-139'})
      assert.equal(initial.status,206)
      assert.equal(initial.headers['content-range'],'bytes 0-139/'+one.bytes.length)
      const rest=await client(resource,{range:'bytes=140-','if-range':initial.headers.etag})
      assert.deepEqual(Buffer.concat([initial.body,rest.body]),one.bytes)
      assert.equal((await client(resource,{range:'bytes=100-','if-range':'"old"'})).status,200)
      assert.equal((await client(resource,{range:'bytes=98-3'})).status,416)
      assert.equal((await client(resource,{range:'bytes=10000000-'})).status,416)
      assert.deepEqual((await client(resource,{range:'bytes=-5'})).body,one.bytes.subarray(-5))
      assert.equal((await client(resource,{},'HEAD')).body.length,0)
      assert.equal((await client(resource,{},'POST')).status,405)
      assert.equal((await client(resource+'?dynamic')).status,404)
      const changed=Buffer.from(second)
      changed[21]^=1
      assert.throws(()=>publish(two.bytes,changed),/signature/)
      assert.deepEqual((await client(channel.path)).body,first)
      const publication=publish(two.bytes,second)
      assert.deepEqual((await client(channel.path,{'if-none-match':etag})).body,second)
      assert.deepEqual((await client(resource)).body,one.bytes)
      assert.throws(()=>publish(one.bytes,first),/approval/)
      const approval=approveRollback(two,one,{privateKey:ctx.rollback.privateKey,notBefore:now,expires:now+60})
      const rollback=signChannel(one,{...ctx,approval})
      publish(one.bytes,rollback)
      assert.deepEqual((await client(channel.path)).body,rollback)
      assert.deepEqual((await client(publication.resource)).body,two.bytes)
      now+=60
      assert.equal((await client(channel.path)).status,503)
      publish(two.bytes,second)
      assert.throws(()=>publish(one.bytes,rollback),/validity/)
      assert.deepEqual((await client(channel.path)).body,second)
      const other=await ctx.build({release:{...ctx.release,version:2},headers:{}})
      assert.throws(()=>publish(other.bytes,signChannel(other,ctx)),/already bound/)
      assert.deepEqual((await client(publication.resource)).body,two.bytes)
    } finally {
      server.close()
      await once(server,'close')
    }
  }))

test('rollback permission binds exact releases, time, storage schema, registration and separate signer', ()=>
  withBuild(async ctx=>{
    const v1=await ctx.build()
    const v3=await ctx.build({release:{...ctx.release,version:3}})
    const now=200000
    const scope={privateKey:ctx.rollback.privateKey,notBefore:now,expires:now+20}
    const verify={now,publicKey:ctx.publicKey,rollbackKey:ctx.rollback.publicKey}
    const approval=approveRollback(v3,v1,scope)
    assert.equal(verifyRollback(approval,v3,v1,verify).toVersion,1)
    assert.throws(()=>verifyRollback(approval,v3,v1,{...verify,now:now-1}),/validity/)
    assert.throws(()=>verifyRollback(approval,v3,v1,{...verify,now:now+20}),/validity/)
    assert.throws(()=>verifyRollback(approval,v3,v1,{...verify,rollbackKey:ctx.publicKey}),/independent/)
    assert.throws(()=>verifyRollback(approval,v3,{...v1,sha256:'c'.repeat(64)},verify),/target/)
    assert.throws(()=>verifyRollback(approval,{...v3,sha256:'f'.repeat(64)},v1,verify),/target/)
    assert.throws(()=>approveRollback(v1,v3,scope),/downgrade/)
    assert.throws(()=>approveRollback(v3,v1,{...scope,expires:now+8*86400}),/window/)
    assert.throws(()=>verifyChannel(approval,ctx),/envelope/)
    assert.throws(()=>verifyChannel(signChannel(v1,ctx),{...ctx,host:{...ctx.host,channel:'beta'}}),/wrong channel/)
    assert.throws(()=>checkTransition(v1.manifest,{...v3.manifest,app:'other'}),/registration/)
    const incompatible={...ctx.release,version:4,schema:{readMin:1,readMax:3,write:3}}
    await assert.rejects(ctx.build({release:incompatible,previous:v1.manifest}),/rollback/)
    const compatible={...ctx.release,version:4,schema:{readMin:1,readMax:2,write:1}}
    await ctx.build({release:compatible,previous:v1.manifest})
  }))
