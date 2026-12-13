import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { development } from '../../sites/wordpress/development.mjs'
import { withHosts } from './devices.mjs'
import { imageControls } from './images.mjs'
import { frameworks,plainControls,scrollControl } from './independent.mjs'

// Exercise actual URL navigation on both native and React Native hosts even
// when the hosted image cannot provide the dedicated WordPress/reference
// environment. This receipt is structurally separate from the S08 archive.
await development('S08',settings=>withHosts(settings,async devices=>{
  const {out,platform}=settings
  assert.deepEqual(devices.map(device=>device.kind),['native','rn'])
  const plain=await plainControls(settings,devices)
  assert.equal(plain.length,2)
  assert.equal(new Set(plain.map(row=>row.url)).size,1)
  const scroll=platform==='android'?await scrollControl(settings,devices):null
  const counters=await frameworks(settings,devices)
  assert.equal(counters.length,8)
  for(const name of ['react-client','react-hydrate','vue-client','vue-hydrate']) {
    const matches=counters.filter(row=>row.name===name)
    assert.deepEqual(matches.map(row=>row.key),[platform+'-native',platform+'-rn'])
    assert(matches.every(row=>row.actions===2 && row.url===matches[0].url))
  }
  const images=await imageControls(settings,devices[0])
  const reactNative=JSON.parse(readFileSync(join(out,platform+'-rn.json')))
  return {device:devices[0].device,osBuild:devices[0].osBuild,reactNative,
    plain,scroll,counters,images}
}))
