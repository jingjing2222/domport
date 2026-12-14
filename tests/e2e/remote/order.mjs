import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withProbes } from '../../ordering/server.mjs'
import { collect } from '../../reference-browser/collect.mjs'
import { open as openSurface } from './surface.mjs'

// The same served documents, gates, HTTP records and event validator drive
// the browser comparisons and the product. Only the browser needs an outer
// frame to observe an otherwise blank tab during the CSS hold.
export async function orderControls(settings,device) {
  const {out,sha,stage}=settings
  const engine='domport-'+device.platform
  const folder=join(out,'order')
  mkdirSync(folder,{recursive:true})
  return withProbes(server=>device.reverse(server.ports,async()=>{
    let scenario,complete
    const direct = {...server,start(name) {
      scenario = name
      complete = false
      const {id,url}=server.start(name)
      return {id,url,scenario:name}
    }, async wait(id,signal) {
      await server.wait(id,signal)
      if (signal.startsWith('report:')) complete = true
    }}
    const adapter = {engine,version:sha,async open(url) {
      // Deliberately withhold the untrusted script endpoint's CA.
      const host = await openSurface(device,{url},true)
      const observations=[]
      const inspect = async()=>{
        const reply = await device.command('inspect',{query:{
          selectors:['body','#early','#tail','#first','#second','#data'],traces:true,class:false}})
        if (reply.page) {
          assert.equal(reply.page.webViews,0)
          assert.deepEqual(reply.page.policy,{realm:'Web',installed:false,grants:0,dispatched:0})
          assert.equal(reply.generation,reply.page.generation)
          assert.equal(reply.revision,reply.page.revision)
        }
        observations.push(reply)
      }
      return {
        async screenshot() {
          if (complete) {
            await host.read('complete',['body','#early'],page=>
              page.complete && page.nodes['#early']?.native?.visible,{traces:true})
          }
          await inspect()
          return host.screenshot()
        },
        async close() {
          try { await inspect() }
          finally {
            writeFileSync(join(folder,engine,scenario+'-native.json'),
              JSON.stringify({sha,stage,engine:'domport',device:device.device,osBuild:device.osBuild,
                frames:host.frames,adapter:device.platform==='ios'?'uikit':'android-view',url,observations}),
              {mode:0o600,flag:'wx'})
            await host.close()
          }
        }
      }
    }}
    const results=await collect(direct,adapter,folder)
    assert.equal(Object.keys(results.cases).length,11)
    assert.equal(results.negatives.length,10)
    assert.equal(Object.values(results.cases).reduce((sum,c)=>sum+c.presentations,0),15)
    return results
  }),{timeout:25000})
}
