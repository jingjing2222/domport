import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { withHttpServer } from '../../harness/services.mjs'
import { open } from './surface.mjs'

const good = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
const checksum = Buffer.from(good)
checksum.writeUInt32BE(0xefbf97db,52)
assert.notEqual(checksum.readUInt32BE(52),crc32(checksum.subarray(37,52)))
const payload = good.subarray(0,47)
const assets = new Map([['/good.png',good],['/checksum.png',checksum],['/payload.png',payload]])

// Each faulty resource keeps an intact 1x1 IHDR. One has an invalid checksum
// and the other ends midway through its compressed data.
const document = `<!doctype html><meta charset="utf-8"><script>
const events = []
for (const name of ['load','error']) document.addEventListener(name, event => {
  if (event.target.localName === 'img') events.push(event.target.id+'='+name)
},true)
addEventListener('load',()=>{
  const state = Array.from(document.querySelectorAll('img'),
    image => [image.id,image.complete,image.naturalWidth,image.naturalHeight].join(':'))
  document.getElementById('state').textContent = events.sort().concat(state).join('|')
})
</script><body>
<img id="checksum" src="/checksum.png" width="40" height="40" alt="Broken checksum">
<img id="good" src="/good.png" width="40" height="40" alt="Valid image">
<img id="payload" src="/payload.png" width="40" height="40" alt="Broken pixels">
<p id="state">Waiting</p><button id="continue">Continue</button>
<script>
document.getElementById('continue').addEventListener('click',e=>e.currentTarget.textContent='Done')
</script>`
const expected = 'checksum=error|good=load|payload=error|checksum:true:0:0|good:true:1:1|payload:true:0:0'

export async function imageControls({out},device) {
  const requests=[]
  return withHttpServer((req,res)=>{
    if(req.url==='/') return res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(document)
    if(!assets.has(req.url))return res.writeHead(404).end()
    requests.push(req.url)
    res.writeHead(200,{'Content-Type':'image/png'}).end(assets.get(req.url))
  },url=>device.reverse([Number(new URL(url).port)],async()=>{
    const host = await open(device,{url},true)
    const dir=join(out,'controls',device.platform+'-images')
    mkdirSync(dir,{recursive:true})
    try {
      const nodes=['#payload','#checksum','#good','#continue','#state']
      const page=await host.read('image-events',nodes,p=>p.complete && p.nodes['#continue']?.native?.visible,
        {traces:true})
      assert.equal(page.nodes['#state'].text,expected)
      assert.deepEqual(requests.sort(),[...assets.keys()].sort())
      assert(page.nodes['#good'].native?.visible)
      const handle=page.nodes['#good'].native.handle
      await host.tap('#continue')
      const after=await host.read('sibling',nodes,p=>p.nodes['#continue']?.text==='Done')
      assert.equal(after.nodes['#good'].native.handle,handle)
      assert.equal(after.nodes['#state'].text,expected)
      writeFileSync(join(dir,'image.png'),await host.screenshot(),{flag:'wx'})
      const summary={url,requests,state:expected}
      writeFileSync(join(dir,'images.json'),JSON.stringify({...summary,frames:host.frames,events:host.events}),{flag:'wx'})
      console.log('Verified invalid images, valid pixels and sibling activation',device.platform)
      return summary
    } finally { await host.close() }
  }))
}
