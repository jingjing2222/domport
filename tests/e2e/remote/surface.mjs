import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

// Failed top-level loads preserve the previous visible document. Its
// complete flag cannot satisfy an observation for the failed navigation.
export function checkNavigation(row) {
  if (row.type!=='navigation' || row.kind!==7) return
  const id = value=>Number.isSafeInteger(value) && value>=0 ? value : '?'
  throw new Error('Navigation failed (request '+id(row.request)+', document '+id(row.document)+', HTTP '+id(row.http)+')')
}

export async function open(device,site,scripting,record = () => {}) {
  const {command,kind,platform} = device
  const profile = randomBytes(12).toString('hex')
  const options = {url:site.url,ca:site.ca?.toString(),profile,scripting}
  const startup = await device.start(options)
  assert.equal(startup.kind,kind)
  if (kind !== 'rn') await command('open',options)
  let snapshot
  const events = []
  const frames = []
  const observed = new Set()

  function consume(reply) {
    const {page} = reply
    for (const row of reply.events.slice(events.length)) {
      events.push(row)
      checkNavigation(row)
      if (row.type === 'error') throw new Error('Native surface failure '+row.code)
    }
    if (!page) return
    assert.deepEqual(page.policy,{realm:'Web',installed:false,grants:0,dispatched:0})
    assert.equal(page.webViews,0)
    assert.equal(page.generation,reply.generation)
    assert.equal(page.revision,reply.revision)
    snapshot = page
  }

  async function read(label,selectors,accept = page => page.complete,config = {}) {
    const started = performance.now()
    const deadline = config.deadline ?? started + (config.timeout ?? 25000)
    const fields = {selectors,traces:config.traces ?? false,class:config.class ?? false}
    if (config.exchange) fields.exchange = true
    let last, revealed
    do {
      const sent = performance.now()
      if (sent >= deadline) break
      const reply = await command('inspect',{query:fields})
      const returned = performance.now()
      consume(reply)
      config.inspect?.({...reply, elapsedMs:returned-started, roundTripMs:returned-sent})
      last = reply
      const page = reply.page
      if (returned >= deadline) break
      if (page && page.revision > 0 && page.viewCount > 1 && accept(page)) {
        const presented = events.some(row => row.type === 'present' && row.generation === page.generation)
        if (config.present !== false && !presented) {
          await delay(50)
          continue
        }
        // An action at the viewport edge can create its answer below the
        // fold. Scroll that specific view once, then require a fresh native
        // snapshot under the same deadline. Never repeat the action.
        if (config.reveal) {
          const node = page.nodes[config.reveal]
          assert(Number.isSafeInteger(node?.id) && node.id>0)
          assert.notEqual(node.id,config.origin?.control,'Control and response share an identity')
          const origin = revealed ?? config.origin
          if (origin && (page.generation !== origin.generation || node.id !== origin.node)) {
            await delay(80)
            continue
          }
          if (node.native?.visible !== true) {
            if (!revealed) {
              revealed = {generation:page.generation,node:node.id}
              await command('reveal',revealed)
            } else await delay(80)
            continue
          }
        }
        const frame = {label,timeNs:reply.timestamp,created:reply.created,host:reply.nativeClass,
          width:reply.width,height:reply.height,eventCount:events.length,page}
        if (config.origin) frame.origin = config.origin
        if (!config.quiet) {
          frames.push(frame)
          await record(frame,events)
        }
        if (presented) observed.add(page.generation)
        return page
      }
      await delay(80)
    } while (performance.now() < deadline)
    const page = last?.page
    const found = Object.keys(page?.nodes ?? {}).filter(k => page.nodes[k])
    // Fixed categories and numeric IDs are safe to retain on a failure. Do
    // not include text content, submitted values, URLs or script exceptions.
    const failures = (page?.traces?.scripts ?? []).filter(r=>['Exception','Failed'].includes(r.event))
      .map(r=>r.queue+'#'+r.element+'='+r.event+'/'+r.failure)
    const resources = page?.traces?.resources ?? []
    const failedResources = resources.filter(r=>r.event==='Failed').map(row=>{
      const response = resources.find(r=>r.ticket===row.ticket && r.event==='Received')
      return row.destination+'#'+row.ticket+'='+row.failure+'/'+(response?.status ?? 'no-response')
    })
    const geometry = found.flatMap(selector=>{
      const v = page.nodes[selector].native
      if (!v) return []
      const box = [v.x,v.y,v.w,v.h].map(value=>Number.isFinite(value) ? value : null)
      return [selector+'='+[v.attached===true,v.visible===true,...box].join('/')]
    })
    const states = events.slice(-4).map(e => e.type+(e.kind ?? '')+'@'+e.generation)
    throw new Error('Timed out on '+label+' at '+(page?.address.path ?? 'no active document')+' '+
      [page?.ready,page?.revision,found.join(','),states.join(','),...failures,...failedResources,...geometry].join(' '))
  }
  let editedGeneration
  async function target(selector,inspect,watch=[]) {
    const selectors = [selector,...watch]
    const exchange = watch.length>0
    const present = page => !!page.nodes[selector]?.native?.attached
    let page = await read('locate '+selector,selectors,present,{present:false,quiet:true,exchange})
    let node = page.nodes[selector]
    if (!node.native.visible || (editedGeneration !== undefined && node.native.clipped)) {
      const {generation,revision} = page
      const id = node.id
      const deadline = performance.now()+4500
      await command('reveal',{generation,node:id})
      page = await read('reveal '+selector,selectors,p => {
        // A selector can resolve to a new control while the host scrolls.
        // Do not activate its replacement, even at identical coordinates.
        assert(p.generation===generation && p.revision>=revision &&
          p.nodes[selector]?.id===id,'Stale reveal for '+selector)
        return present(p) && p.nodes[selector].native.visible
      },{deadline,present:false,quiet:true,exchange})
      node = page.nodes[selector]
    }
    if (platform === 'android' && editedGeneration !== undefined) {
      // A hidden keyboard is not sufficient if the control is still moving
      // or the document worker has not applied the final viewport revision.
      // Sample before sending a single physical tap. Never replay an input.
      const generation = editedGeneration, id = node.id
      let previous
      page = await read('settle '+selector,selectors,p=>{
        const v = p.nodes[selector]?.native
        if (p.generation!==generation || p.nodes[selector]?.id!==id ||
            !v?.ready || !v.attached || !v.visible || v.w<=0 || v.h<=0) {
          previous = undefined
          return false
        }
        const sample = [p.revision,v.handle,v.x,v.y,v.w,v.h,v.cx,v.cy]
        const stable = previous && sample.every((value,i)=>value===previous[i])
        previous = sample
        return stable
      },{present:false,quiet:true,timeout:6000,inspect,exchange})
      node = page.nodes[selector]
      editedGeneration = undefined
    }
    assert.ok(node.native.w>0 && node.native.h>0)
    if (platform === 'android') {
      const {x,y,w,h,cx,cy} = node.native
      assert(cx>=x && cx<x+w && cy>=y && cy<y+h,'Tap outside native viewport for '+selector)
    }
    return {generation:page.generation,node:node.id,...node.native}
  }
  async function tap(selector,inspect,{watch,before}={}) {
    const item = await target(selector,inspect,watch)
    before?.(snapshot)
    if (platform === 'android') await device.tap(item.cx,item.cy)
    else await command('activate',{generation:item.generation,node:item.node})
    return item
  }
  async function fill(selector,value) {
    const item = await target(selector)
    const {generation,node,handle} = item
    const android = platform === 'android'
    function editor(page) {
      const current = page.nodes[selector]
      assert(page.generation===generation && current?.id===node && handle!=null &&
        current.native?.handle===handle,'Stale editor '+selector)
      return current.native
    }
    let field = item
    if (android) {
      // An autofocus can resize the window before the first edit. The IME may
      // remain open, but the field and its visible tap point must stop moving.
      let previous
      const stable = page => {
        const view = editor(page)
        const {x,y,w,h,cx,cy,focused} = view
        const {host,window} = page.androidBounds
        if (!view.tapReady || !view.attached || !view.visible ||
            ![host,window,[x,y,x+w,y+h]].every(([l,t,r,b])=>l<=cx && cx<r && t<=cy && cy<b)) {
          previous = undefined
          return false
        }
        const sample = [page.revision,x,y,w,h,cx,cy,focused,...host,...window]
        const settled = previous && sample.every((value,i)=>value===previous[i])
        previous = sample
        return settled
      }
      stable(snapshot)
      field = editor(await read('editor '+selector,[selector],stable,{timeout:6000,present:false,quiet:true}))
    }
    if (!field.focused) {
      if (android) await device.tap(field.cx,field.cy)
      else await command('activate',{generation,node})
      await read('focus '+selector,[selector],p => {
        if (!android) return p.generation===generation && p.nodes[selector]?.native?.focused
        const current = editor(p)
        return current.attached && current.focused
      },{timeout:6500,present:false,quiet:true})
    }
    const edited = await command('edit',{generation,node,value,...(android ? {handle} : {})})
    if (platform === 'android') {
      const settled = edited.events.at(-1)
      assert.equal(settled.type,'ime-hidden')
      assert(settled.frames>=3 && settled.height>0)
      assert.equal(settled.generation,item.generation)
      editedGeneration = item.generation
    }
    return item
  }
  async function screenshot() {
    const png = await device.screenshot()
    assert.equal(png.readUInt32BE(),0x89504e47)
    return png
  }
  return {platform,read,tap,fill,target,events,frames,observed,screenshot,
    get current() { return snapshot },
    open: url => command('open',{url}), back: () => command('back'),
    forward: () => command('forward'), close: () => command('dispose')}
}
