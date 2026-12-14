import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { channel } from 'node:diagnostics_channel'
import { matrix } from '../../harness/evidence.mjs'
import { labels } from './verify.mjs'
import { wordpressFailure } from '../../harness/wordpress.mjs'

// A partial run still needs a terminal result. Otherwise a later review cannot
// distinguish a failed deployment from a suite that was never launched.
export function recordFailure({out,sha,stage,platform},key,error) {
  assert.match(sha,/^[a-f0-9]{40}$/)
  assert(['w13','integration',...matrix.stages].includes(stage))
  assert(matrix.platforms.includes(platform))
  assert(key===null || matrix.wordpressCases.includes(key))
  // Only the WordPress harness can attach command metadata. Never serialize
  // an exception, its message, a command line, or a response from a host.
  const command = wordpressFailure(error)
  const phase = key===null ? 'Remote host' : 'WordPress '+key+(command ? ' '+command.step : '')
  const result = {sha,stage,platform,status:'FAIL',phase,command}
  writeFileSync(join(out,'result.json'),JSON.stringify(result)+'\n',{flag:'wx',mode:0o600})
}

const incoming = channel('http.server.request.start')
const number = value => Number.isFinite(value) ? value : null
const rect = view => view ? {
  attached:view.attached===true, visible:view.visible===true,
  x:number(view.x), y:number(view.y), w:number(view.w), h:number(view.h)
} : null

// The Rust observer emits only closed failure categories. Treat a raw or
// unexpected message as unknown, even when supplied by a broken observer.
const resourceFailures = new Set([
  'network-timeout','network-mime','cookie-store','mixed-content','request','integrity','cors',
  'response-quota','cache','offline','origin-policy','script-policy','service-worker','csp',
  'connection-lost','network-or-tls','response-body','network','script-exception','quota','stale',
  'denied','syntax','policy','cancelled','http-status','mime','decode','cycle'
])

const phases = new Set(['starting','rejected','pending','head','body','end','delivered',
  'cancelled','network-or-tls','connection-lost','timeout','response-body','cors','offline','failed'])
const counter = value=>Number.isSafeInteger(value) && value>=0 ? value : null
const ioKinds = new Set(['reset','unexpected-eof','broken-pipe','refused','aborted','not-connected',
  'invalid-data','timed-out','other','none'])
function sendDetails(row) {
  if (row.phase!=='network-or-tls' && row.phase!=='timeout') return
  if (!(counter(row.ticket)>0 && counter(row.sequence)>0) ||
      row.status!==0 || row.bytes!==0 || row.local!==false) return
  return classifiedSend(row)
}
function classifiedSend(row) {
  const {builder,connect,timeout,request,body,io}=row.send ?? {}
  if (![builder,connect,timeout,request,body].every(v=>typeof v==='boolean')) return
  if (!ioKinds.has(io) || timeout!==(row.phase==='timeout')) return
  return {builder,connect,timeout,request,body,io}
}
function webRequest(row) {
  if (!row) return null
  const send=sendDetails(row)
  return {sequence:counter(row.sequence),ticket:counter(row.ticket),
    kind:['fetch-get','xhr-post','other'].includes(row.kind) ? row.kind : null,
    phase:phases.has(row.phase) ? row.phase : null,status:counter(row.status),bytes:counter(row.bytes),
    local:typeof row.local==='boolean' ? row.local : null,...(send ? {send} : {})}
}

// Preserve evidence even if the next action times out and no complete tape
// can be written. Only retain fixed role names, counters and closed codes.
function loadSummary(traces) {
  if (!traces) return
  const resources=traces.resources ?? []
  const scripts=traces.scripts ?? []
  const failure = code=>resourceFailures.has(code)?code:'unknown'
  function failedResource(r) {
    const row={
      ticket:counter(r.ticket),request:counter(r.request),element:counter(r.element),
      cause:r.event==='Cancelled'?'cancelled':failure(r.failure)
    }
    if (row.ticket>0 && row.request>0 && counter(r.sequence)>0 && r.status===undefined &&
        (row.cause==='network-or-tls' || row.cause==='network-timeout')) {
      const phase=row.cause==='network-timeout'?'timeout':'network-or-tls'
      const send=classifiedSend({phase,send:r.send})
      if (send) row.send=send
    }
    return row
  }
  function role(file) {
    const matches=resources.filter(r=>typeof r.address?.path==='string' && r.address.path.endsWith('/'+file))
    const first=matches.find(r=>r.event==='Discovered')
    const id=counter(first?.element)
    const execution=id>0?scripts.filter(s=>s.element===id):[]
    return {ticket:counter(first?.ticket),element:id,received:counter(matches.find(r=>r.event==='Received')?.status),
      applied:matches.filter(r=>r.event==='Applied').length,
      finished:execution.filter(s=>s.event==='Finished').length}
  }
  return {styles:role('notes.css'),jquery:role('jquery.min.js'),footer:role('footer.js'),
    failures:resources.filter(r=>r.event==='Failed'||r.event==='Cancelled').map(failedResource),
    exceptions:scripts.filter(r=>r.event==='Exception'||r.event==='Failed').map(r=>counter(r.element))}
}

// A path label connects parser tickets and local cache hits to gateway
// requests, including requests that differ in their query strings. The table
// is scoped to one pair and discarded. The verifier compares exact routes.
function traffic({live,replay},scripting) {
  const paths = new Map()
  function asset(path) {
    if (typeof path !== 'string') return null
    const key = path.split('?')[0]
    if (!paths.has(key)) paths.set(key,paths.size+1)
    return paths.get(key)
  }
  const permitted = (value,choices) => choices.includes(value) ? value : null
  function project({responses,observation}) {
    return {
      responses:responses.map(({path,capture:c,session,status,bytes,reused})=>({
        asset:asset(path),source:number(c.source),route:number(c.route),request:number(c.request),
        variant:number(c.variant),conditional:c.conditional===true,shareable:c.shareable===true,
        status:number(status),bytes:number(bytes),reused:reused===true,sent:session.sent.map(number)
      })),
      frames:observation.frames.map(({label,page})=>({
        label:permitted(label,labels[Number(scripting)]),generation:number(page.realmGeneration),
        local:page.localResponses.map(hit=>({asset:asset(hit.path),request:number(hit.request)})),
        resources:(page.traces?.resources ?? []).map(row=>({
          asset:asset(row.address?.path),ticket:number(row.ticket),request:number(row.request),
          destination:permitted(row.destination,['style','script','module','image','iframe','font']),
          event:permitted(row.event,['Discovered','Requested','Reused','Received','Applied','Failed','Cancelled']),
          ...(row.event==='Failed'?{failure:resourceFailures.has(row.failure)?row.failure:'unknown'}:{}),
          status:number(row.status)
        }))
      }))
    }
  }
  return {live:project(live),replay:project(replay)}
}

// A socket ordinal distinguishes a fresh connection from a reused one.
// Count every request on that socket, including paths that aren't retained.
// A gateway ordinal has no implied relation to a client request ID.
function observeAssets(site,assets) {
  const sockets=new WeakMap()
  let serial=0
  const roles=new Map()
  if (site.coreURL) {
    const prefix=new URL(site.coreURL).pathname
    roles.set(prefix+'wp-includes/js/jquery/jquery.min.js','jquery')
    roles.set(prefix+'wp-content/mu-plugins/field-notes/notes.css','styles')
    roles.set(prefix+'wp-content/mu-plugins/field-notes/footer.js','footer')
  }
  return (request,response,mode)=>{
    const {socket,url}=request
    if (!sockets.has(socket)) sockets.set(socket,{conn:++serial,n:0})
    const c=sockets.get(socket)
    const ordinal=++c.n
    if (request.method!=='GET' || typeof url!=='string' ||
        /[\x00-\x20\x7f\\#]|%(?![a-f0-9]{2})/i.test(url)) return
    const role=roles.get(url.split('?',1)[0])
    if (!role) return
    const row={mode,role,conn:c.conn,ordinal,ns:process.hrtime.bigint().toString(),
      closedNs:null,status:null,finished:false}
    assets.push(row)
    response.once('finish',()=>{row.finished=true})
    response.once('close',()=>{
      row.closedNs=process.hrtime.bigint().toString()
      row.status=response.headersSent?number(response.statusCode):null
    })
  }
}

// Commit diagnostic samples as the host responds. A later login, verification
// or replay failure must not discard the native evidence from the first load.
// Project a fixed set of numeric/boolean fields. Never serialize a native
// response, network value, DOM string, command payload or exception here.
export function journal({out,sha},site,device,scripting) {
  assert(matrix.wordpressCases.includes(site.key))
  assert(['ios','android'].includes(device.platform) && ['native','rn'].includes(device.kind))
  assert.match(sha,/^[a-f0-9]{40}$/)
  // withSite passes URL.port (a decimal string). The server's socket
  // exposes the same port as a number. Normalize before matching requests.
  const port = typeof site.port==='string' ? Number(site.port) : site.port
  if (site.port!==undefined) {
    assert(Number.isInteger(port) && port>0 && port<=65535 && String(port)===String(site.port),
      'Expected a canonical WordPress gateway port')
  }
  const folder = join(out,'diagnostics',site.key,device.platform+'-'+device.kind)
  mkdirSync(folder,{recursive:true,mode:0o700})
  const path = join(folder,scripting?'scripts.jsonl':'document.jsonl')
  const write = (row,flag='a') => writeFileSync(path,JSON.stringify(row)+'\n',{flag,mode:0o600})
  write({event:'started',sha,scripting},'wx')
  let phase = 'start'
  // Keep a request's original visit even when the socket closes later.
  // Observe the fixture listener only. A finished write does not certify
  // client receipt, DOM publication or a successful permission check.
  const requests = []
  const visits = new Map()
  const assets = []
  const observeAsset = observeAssets(site,assets)
  function started({request,response}) {
    if (request.socket?.localPort!==port) return
    if (!visits.has(phase)) return
    visits.set(phase,visits.get(phase)+1)
    observeAsset(request,response,phase)
    const path = request.url?.split('?',1)[0] ?? ''
    const channel = /^\/(?:blog\/|wp\/)?wp-json\/field-notes\/v1\/notebook\/?$/.test(path) ? 'rest' :
      /^\/(?:blog\/|wp\/)?wp-admin\/admin-ajax\.php$/.test(path) ? 'ajax' : null
    if (!channel) return
    const row = {event:'permission-request',mode:phase,channel,
      ns:process.hrtime.bigint().toString(),closedNs:null,status:null,finished:false}
    requests.push(row)
    response.once('close',()=>{
      row.closedNs = process.hrtime.bigint().toString()
      if (response.headersSent) row.status = number(response.statusCode)
      row.finished = response.writableFinished===true
    })
  }
  const observe = scripting && port!==undefined
  if (observe) incoming.subscribe(started)
  return {
    visit(mode) {
      assert(['live','replay'].includes(mode))
      phase = mode
      if (observe) visits.set(mode,0)
      write({event:'opening',mode})
      return (label,reply,pending)=>{
        const {width,height,page,eventCount,events}=reply
        assert(label==='inspect' || labels[Number(scripting)].includes(label))
        const nodes = page?.nodes
        let probe
        if (pending!==undefined) assert(label==='inspect' && scripting && labels[1].includes(pending))
        if (pending!==undefined && /-(rest|ajax)$/.test(pending)) {
          const key = pending.endsWith('-rest') ? '#rest' : '#ajax'
          const button = nodes?.[key]
          probe = {pending,exchange:webRequest(page?.exchange),control:rect(button?.native),answer:rect(nodes?.[key+'-result']?.native),
            actions:events?.filter(e=>Number.isSafeInteger(button?.id) && (e.type==='tap' || e.type==='activate') &&
              e.generation===page?.generation && e.id===button?.id).length ?? 0}
        }
        if (pending!==undefined && !probe) {
          assert(['first-login','first-subscriber','logout','second-login','second-subscriber','reload'].includes(pending))
          const id = n => Number.isSafeInteger(n) && n>=0 ? n : null
          const generation = id(reply.generation)
          const seen = type => generation!==null && (events?.some(e=>e.type===type && e.generation===generation) ?? false)
          // A missing page may be a stale snapshot discarded by the native
          // observer, even when the new document is already mounted.
          probe = {pending, hostGeneration:generation, hostRevision:id(reply.revision),
            observedGeneration:id(reply.observedGeneration), observedRevision:id(reply.observedRevision),
            elapsedMs:number(reply.elapsedMs), roundTripMs:number(reply.roundTripMs),
            mounted:seen('mount'), presented:seen('present'), matched:!!page}
          const submit = nodes?.['#wp-submit']?.native
          if (submit && pending.endsWith('-subscriber')) {
            probe.submit = {...rect(submit),cx:number(submit.cx),cy:number(submit.cy),
              ready:submit.ready===true,clipped:submit.clipped===true}
          }
        }
        write({event:label,mode,probe,loads:label==='inspect'?undefined:loadSummary(page?.traces),ns:process.hrtime.bigint().toString(),
          generation:number(page?.generation),revision:number(page?.revision),
          events:number(eventCount ?? events?.length),width:number(width),height:number(height),
          complete:page?.complete===true,views:number(page?.viewCount),
          ridge:rect(nodes?.['#recent-walks a']?.native),steps:rect(nodes?.['#take-step']?.native)})
      }
    },
    verify(tape) {
      phase='verification'
      const name = scripting?'scripts-traffic.json':'document-traffic.json'
      writeFileSync(join(folder,name),JSON.stringify({sha,scripting,...traffic(tape,scripting)})+'\n',
        {flag:'wx',mode:0o600})
      write({event:'verifying'})
    },
    finish(passed) {
      if (observe) {
        incoming.unsubscribe(started)
        writeFileSync(join(folder,'scripts-assets.json'),JSON.stringify({sha,assets})+'\n',
          {flag:'wx',mode:0o600})
      }
      for (const [mode,count] of visits) write({event:'gateway-requests',mode,count})
      for (const row of requests) write(row)
      write({event:passed?'verified':'failed',phase})
    }
  }
}
