import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { withHttpServer } from '../../harness/services.mjs'
import { withPlainSite } from '../../sites/plain/site.mjs'
import { colorCount } from '../../sites/plain/frame.mjs'
import { build,names,server,typedValue } from '../../../examples/frameworks/build.mjs'
import { open } from './surface.mjs'
import { assertScrollWindow } from './scroll-window.mjs'

const port = url => Number(new URL(url).port)
const label = device => device.platform+'-'+device.kind
const evidence = (out,key,name,data) => {
  const dir = join(out,'controls',key)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,name),Buffer.isBuffer(data)?data:JSON.stringify(data),{flag:'wx'})
}
const ready = (page,name) => page.complete && page.nodes[name]?.native?.attached

export async function plainControls({out,origins},devices) {
  return withPlainSite(async site => {
    const cases = []
    for (const device of devices) {
      await device.reverse([port(site.url)],async ()=>{
        const at = site.requests.length
        const key = label(device)
        const host = await open(device,site,false)
        try {
          const elements = ['h1','a','input','button','#detail']
          const index = await host.read('index',elements,p=>ready(p,'a'),{traces:true})
          assert.equal(index.nodes.h1.text,'Hill walks')
          assert.equal(index.nodes.a.link.path,'/paths/ridge.html')
          assert(!index.traces.scripts.length)
          await host.tap('a')
          const details = await host.read('details',elements,p=>ready(p,'#detail'))
          assert.equal(details.nodes['#detail'].text,'Follow the fence.')
          await host.tap('a')
          await host.read('fragment',elements,p=>ready(p,'#detail') && p.address.fragment==='detail')
          await host.back()
          await host.read('back-fragment',elements,p=>ready(p,'#detail') && !p.address.fragment)
          await host.back()
          await host.read('back-index',elements,p=>ready(p,'input') && p.address.path==='/')
          await host.fill('input','Ridge')
          await host.tap('button')
          const saved = await host.read('saved',elements,p=>ready(p,'a') && p.address.path==='/saved',{traces:true})
          assert.equal(saved.nodes.h1.text,'Saved')
          assert.deepEqual(site.requests.slice(at).filter(r=>r[0]==='POST'),[['POST','/visit']])
          const stream = site.start()
          await host.open(stream.url)
          const early = await host.read('early',['#early','#tail'],p=>p.nodes['#early']?.native?.visible,{traces:true})
          assert(!early.complete && !early.nodes['#tail'])
          assert.equal(early.nodes['#early'].text,'Clear skies • 맑음')
          const first = await host.screenshot()
          const pixels = colorCount(first,[36,113,76],16)
          assert(pixels > 1000,'No visible streamed marker')
          evidence(out,key,'first.png',first)
          stream.release()
          const done = await host.read('eof',['#early','#tail'],p=>ready(p,'#tail'),{traces:true})
          assert.equal(done.generation,early.generation)
          assert.equal(done.nodes['#early'].native.handle,early.nodes['#early'].native.handle)
          assert.equal(done.nodes['#tail'].text,'Outlook updated')
          assert.deepEqual(stream.timeline.map(e=>e.event),['chunk','visible','eof'])
          evidence(out,key,'plain.json',{url:site.url,stream:stream.url,timeline:stream.timeline,pixels,
            events:host.events,frames:host.frames,requests:site.requests.slice(at)})
          cases.push({key,url:site.url,pixels,stream:stream.url})
          console.log('Verified plain, stream',key)
        } finally { await host.close() }
      })
    }
    return cases
  },origins?.plain)
}

const note = '#root #note'
const controls = ['#root','#action',note,'#hint']
const unchanged = (a,b,selector) => {
  assert.equal(a.nodes[selector].id,b.nodes[selector].id)
  assert.equal(a.nodes[selector].native.handle,b.nodes[selector].native.handle)
}

async function counter(host,n,initial) {
  const page = await host.read('count-'+n,controls,p=>{
    const action = p.nodes['#action']
    return ready(p,'#action') && action.text==='Count '+n && p.nodes['#hint']?.text==='Step '+n &&
      action.class===(n%2?'narrow':'wide')
  },{traces:true,class:true})
  if (initial) {
    for (const selector of ['#action',note]) unchanged(initial,page,selector)
    assert.equal(page.nodes[note].native.text,typedValue)
  }
  const button = page.nodes['#action'].native
  const hint = page.nodes['#hint'].native
  const scale = host.platform==='ios'?1:page.viewport.scale
  assert(Math.abs(button.w/scale-(n%2?176:224))<=1)
  assert(Math.abs((button.x+button.w-hint.x-hint.w)/scale)<=1)
  return page
}

export async function frameworks({out,origins},devices) {
  const fixtures = await build(join(out,'frameworks'))
  const requests = []
  const cases = []
  let gate
  const handler = server(fixtures,row=>requests.push(row),()=>gate?.promise)
  return withHttpServer(handler,async base=>{
    for (const device of devices) {
      await device.reverse([port(base)],async ()=>{
        for (const name of names) {
          const key = label(device)
          const hydration = fixtures[name].holdEntry
          const start = requests.length
          const url = base+name+'/'
          gate = Promise.withResolvers()
          const host = await open(device,{url},true)
          try {
            const pending = await host.read('initial',controls,p=>p.nodes['#root']?.native?.attached &&
              (hydration ? p.nodes[note]?.native?.visible : !p.nodes['#action']),{traces:true,present:hydration})
            assert(!pending.complete)
            let before
            if (hydration) {
              await host.fill(note,typedValue)
              before = await host.read('input',controls,p=>p.nodes[note]?.native?.focused &&
                p.nodes[note].native.text===typedValue)
              unchanged(pending,before,note)
            } else assert.equal(pending.nodes['#root'].text,'')
            gate.resolve()
            const first = await counter(host,0,before)
            if (hydration) assert(first.nodes[note].native.focused,'Lost input focus on hydration')
            else {
              await host.fill(note,typedValue)
              await host.read('input',controls,p=>p.nodes[note]?.native?.text===typedValue)
            }
            for (const n of [1,2]) {
              await host.tap('#action')
              await counter(host,n,first)
              const end = performance.now()+5000
              while (requests.slice(start).filter(r=>r.method==='POST').length<n && performance.now()<end) await delay(25)
            }
            const screen = await host.screenshot()
            const loads = requests.slice(start)
            assert.deepEqual(loads.filter(r=>r.method==='POST').map(r=>[r.path,r.body]),[['action','1'],['action','2']])
            assert.deepEqual(loads.filter(r=>r.method==='GET').map(r=>r.path).sort(),
              ['action.mjs','app.mjs','entry.mjs','index.html'])
            evidence(out,key,name+'.png',screen)
            evidence(out,key,name+'.json',{url,events:host.events,frames:host.frames,loads})
            cases.push({key,url,name,hydration,actions:2})
            console.log('Verified',key,name)
          } finally { gate.resolve(); await host.close() }
        }
      })
    }
    return cases
  },origins?.frameworks)
}

// The Fabric parent and the SDK host consume the same overflowing document.
// Exercise the actual Android scroll container after asynchronous input plans
// have been attached. A forced repaint must not cause a new mount or layout.
export async function scrollControl({out},devices) {
  const html = '<!doctype html><meta charset="utf-8"><button id="top">Near</button>' +
    '<div style="height:1800px;background:#eff4fb">Open space</div><button id="end">Far</button>'
  return withHttpServer((_request,response)=>{
    response.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'}).end(html)
  },async url=>{
    const results = []
    for (const device of devices) {
      await device.reverse([port(url)],async()=>{
        const key = label(device)
        const host = await open(device,{url},false)
        try {
          const selectors = ['#top','#end']
          const shown = (page,name) => page.nodes[name]?.native?.visible
          const near = await host.read('near',selectors,p=>
            ready(p,'#end') && shown(p,'#top') && !shown(p,'#end'))
          const bounds=assertScrollWindow(host.frames.at(-1),'#top')
          await host.target('#end')
          const far = await host.read('far',selectors,p=>shown(p,'#end') && !shown(p,'#top'))
          assertScrollWindow(host.frames.at(-1),'#end',bounds)
          evidence(out,key,'scrolled.png',await host.screenshot())
          await host.target('#top')
          const restored = await host.read('near-again',selectors,p=>shown(p,'#top') && !shown(p,'#end'))
          assertScrollWindow(host.frames.at(-1),'#top',bounds)
          for (const id of selectors) {
            unchanged(near,far,id)
            unchanged(near,restored,id)
            assert.equal(restored.nodes[id].native.h,near.nodes[id].native.h)
            assert.equal(restored.nodes[id].native.w,near.nodes[id].native.w)
          }
          assert(far.nodes['#top'].native.y < near.nodes['#top'].native.y)
          const sample = async()=>{
            const {revision,layoutPasses,batches,created,generation} = await device.command('redraw')
            return {revision,layoutPasses,batches,created,generation}
          }
          const before = await sample()
          const after = await sample()
          assert(before.batches>0)
          if (device.kind==='rn') assert(before.layoutPasses>0)
          assert.deepEqual(after,before,'Unnecessary layout or mount work while idle')
          evidence(out,key,'scroll.json',{url,frames:host.frames,events:host.events,before,after})
          results.push({key,url,before,after})
          console.log('Verified scroll and idle redraw',key)
        } finally { await host.close() }
      })
    }
    return results
  })
}
