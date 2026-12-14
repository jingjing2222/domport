import assert from 'node:assert/strict'
import { test } from 'node:test'
import { withHttpServer } from '../../harness/services.mjs'
import { withPlainSite } from '../../sites/plain/site.mjs'
import { certificates,withGateway } from '../../sites/wordpress/gateway.mjs'
import { endpoints,originPlan } from './origins.mjs'

const sha='e5b4'.repeat(10)
test('fixture URLs are independent of architecture, with distinct high ports and fixed layouts',()=>{
  assert.equal(originPlan({stage:'integration',sha}),undefined)
  for(const stage of ['integration','w13','candidate','main']) {
    const pair={stage,sha,paired:stage==='integration'}
    const plan=originPlan(pair)
    const urls=endpoints({...pair,platform:'android'})
    assert.deepEqual(urls,endpoints({...pair,platform:'ios'}))
    const ports=new Set([plan.plain.port,plan.frameworks,...Object.values(plan.wordpress)])
    assert.equal(ports.size,8)
    for(const port of ports) assert(port>=24000 && port<31200)
    for(const theme of ['classic','block']) {
      const {url,core}=urls.wordpress[theme+'-split']
      assert.equal(core,url+'wp/')
      assert.equal(new URL(url).pathname,'/')
      assert.equal(new URL(urls.wordpress[theme+'-blog'].url).pathname,'/blog/')
    }
  }
})

test('an occupied loopback port fails closed for HTTP, streams and HTTPS',async()=>{
  await withHttpServer((_req,res)=>res.writeHead(403).end(),async occupied=>{
    const port=Number(new URL(occupied).port)
    const unexpected=()=>assert.fail('An alternate endpoint was used')
    await assert.rejects(withHttpServer(unexpected,unexpected,port),{code:'EADDRINUSE'})
    await assert.rejects(withPlainSite(unexpected,{port}),{code:'EADDRINUSE'})
    await assert.rejects(withGateway({ca:certificates().ca},unexpected,port),{code:'EADDRINUSE'})
  })
})

test('two fresh hosts and two runs observe identical stream URLs and byte delivery',async()=>{
  const options={stage:'w13',sha}
  const {plain}=originPlan(options)
  const expected=endpoints(options)
  for(let index=0;index<2;index++) {
    await withPlainSite(async site=>{
      assert.equal(site.url,expected.plain)
      for(let i=0;i<2;i++) {
        const stream=site.start()
        assert.equal(stream.url,expected.stream)
        assert.throws(()=>site.start(),/in flight/)
        const response=await fetch(stream.url,{headers:{Connection:"close"}})
        stream.release()
        assert.match(await response.text(),/Clear skies.*Outlook updated/)
      }
    },plain)
  }
})
