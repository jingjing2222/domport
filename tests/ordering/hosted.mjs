import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { development } from '../sites/wordpress/development.mjs'
import { sha256 } from '../sites/wordpress/assets.mjs'
import { developmentAndroid } from '../reference-browser/android.mjs'
import { ios } from '../reference-browser/ios.mjs'
import { withProbes } from './server.mjs'
import { validate } from './validate.mjs'

await development('S07',async({out,platform,stage})=>{
  const cases=['reverse-early','reverse-late','stream','stream-gzip','modules','errors']
  const system=await withProbes(server=>platform==='ios'
    ? ios(server,out,cases) : developmentAndroid(server,out,cases,stage))
  assert.equal(system.engine,platform==='ios'?'WKWebView':'AndroidWebView')
  assert.deepEqual(Object.keys(system.cases),cases)
  assert.equal(system.negatives.length,10)
  const traces={}
  const read=path=>readFileSync(join(out,system.engine,path))
  for(const key of cases) {
    const bytes=read(system.cases[key].trace)
    const trace=JSON.parse(bytes)
    assert.equal(trace.scenario,key)
    validate(trace)
    for(const frame of trace.presentations)
      assert.equal(sha256(read(frame.path)),frame.sha256)
    traces[key]=sha256(bytes)
  }
  return {system,traces}
})
