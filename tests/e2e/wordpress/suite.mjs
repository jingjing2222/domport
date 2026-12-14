import assert from 'node:assert/strict'
import { emittedTags } from '../../sites/wordpress/browser.mjs'
import { checkSecrets } from '../../sites/wordpress/verify.mjs'
import { withSite } from '../../sites/wordpress/site.mjs'
import { verifyDocumentAssets, verifyPair } from './verify.mjs'
import { journal } from './diagnostics.mjs'
import { exercise } from './walk.mjs'
import { writeProof } from './evidence.mjs'

export async function deployment(settings,site,devices) {
  const results = []
  const tags = emittedTags((await site.fetch()).body)
  checkSecrets(tags,[])
  for (const device of devices) {
    const name = [site.key,device.platform,device.kind].join('/')
    console.log('Opening',name)
    await device.reverse([site.port],()=>site.withAccount(async account=>{
      const secrets = [account.username,account.password]
      const tapes = []
      const screenshots = []
      for (const scripting of [false,true]) {
        const images = {live:{},replay:{}}
        const trace = journal(settings,site,device,scripting)
        let passed = false
        try {
          const tape = await site.pair(async mode=>{
            const sample = trace.visit(mode)
            const result = await exercise({device,site,scripting,account,mode,
              inspect(reply,pending) { sample('inspect',reply,pending) },
              record(frame) {
                sample(frame.label,frame)
                checkSecrets(frame,secrets)
                // Keep the partial journal, then reject a broken document before its next input.
                verifyDocumentAssets([frame],site,scripting)
                settings.progress?.({name,scripting,mode,label:frame.label,generation:frame.page.generation})
              },
              save(label,data) { images[mode][label]=data }
            })
            console.log('Observed',name,scripting?'scripts':'document',mode,result.frames.length)
            return result
          },{sessions:true})
          trace.verify(tape)
          tape.recording = verifyPair(tape,site,scripting,secrets)
          tapes.push(tape)
          screenshots.push(images)
          passed = true
        } finally {
          trace.finish(passed)
        }
      }
      for (const mode of ['live','replay']) {
        results.push(writeProof(settings,site,device,tapes,mode,tags,screenshots,secrets))
      }
    }))
  }
  assert.equal(new Set(results.map(r=>r.url)).size,1)
  assert.equal(results.length,devices.length*2)
  return results
}

export const runSite = (settings,key,devices) => withSite(key,site=>deployment(settings,site,devices),settings.origins?.wordpress[key])
