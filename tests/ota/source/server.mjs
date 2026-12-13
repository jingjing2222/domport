import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { publicKeyBytes } from '../../../packages/ota/index.js'
import { baseline, identity, withBuild } from '../pack/fixture.mjs'

const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'https://127.0.0.1:' + server.address().port
}
const shutdown = server => { server.close(); server.closeAllConnections() }
const key = pub => publicKeyBytes(pub).toString('hex')
const policy = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'"

await withBuild(async ctx => {
  await rm(ctx.dist, { recursive:true })
  const { ca, tls } = await identity(ctx.directory)
  const log = []
  const record = (kind, req) => {
    const row = { kind, path:req.url, method:req.method, cookie:req.headers.cookie ?? '' }
    log.push(row)
    return row
  }
  const external = createServer(tls, (req,res) => {
    record('external',req)
    res.writeHead(200, {'content-type':'text/html;charset=utf-8'})
    res.end('<!doctype html><body id="outside">other origin' +
      '<script>globalThis.privilege=typeof __dp_domport_haptics_v1_m1</script></body>')
  })
  let files, release
  const web = createServer(tls, async (req,res) => {
    const row = record('web',req)
    const name = req.url.substring('/app/'.length)
    if (req.url === '/app/frame.html?route=child') {
      // The initial iframe loads this exact signed URL locally. Only the
      // child's deliberate GET form submission belongs on this connection.
      res.writeHead(200, {'content-type':'text/html;charset=utf-8','cache-control':'no-store'})
      return res.end('<!doctype html><body><p id="answer">from server</p><script src="frame-confirm.js"></script>')
    }
    if (req.url === '/app/frame-confirm.js') {
      res.writeHead(200, {'content-type':'text/javascript;charset=utf-8','cache-control':'no-store'})
      return res.end("parent.postMessage(document.getElementById('answer').textContent+':'+location.search+" +
        "':'+typeof __dp_domport_haptics_v1_m1,'*')")
    }
    if (req.url === '/app/inline-source.js') {
      res.writeHead(200, {'content-type':'text/javascript;charset=utf-8', 'cache-control':'no-store'})
      return res.end("parent.postMessage('web:'+document.URL+':'+new URL(document.baseURI).pathname+" +
        "':'+typeof __dp_domport_haptics_v1_m1,'*')")
    }
    if (req.url === '/app/api.json') {
      let body = ''
      for await (const chunk of req) body += chunk
      row.body = body
      res.writeHead(200, {'content-type':'application/json', 'cache-control':'no-store'})
      return res.end(JSON.stringify({source:'network', method:req.method, body}))
    }
    if (!req.url.startsWith('/app/') || /^(frame|listener)/.test(name) ||
        !Object.hasOwn(files,name)) return res.writeHead(409).end()
    // W11 applies the same header list and bytes to both static inputs.
    const asset = release.manifest.files.find(file=>file.path===name)
    assert(asset)
    const body = Buffer.from(files[name])
    assert.equal(asset.size,body.length)
    res.sendDate = false
    res.writeHead(200, {...Object.fromEntries(asset.headers),
      'content-type':asset.mime,'content-length':body.length})
    res.end(body)
  })
  try {
    const origin = await listen(web)
    const outside = await listen(external)
    const client = await build({bundle:true,write:false,format:'iife',platform:'browser',
      stdin:{resolveDir:fileURLToPath(new URL('../../../',import.meta.url)),contents:
        "import { haptics } from './packages/haptics/index.js';" +
        "globalThis.supported=haptics.selectionChanged.isSupported();" +
        "globalThis.ask=()=>haptics.selectionChanged().then(r=>globalThis.answer=r.status);"}})
    files = {
      'index.html':'<!DOCTYPE html><html><head><meta charset="utf-8">' +
        '<link rel="stylesheet" href="card.css"><script src="start.js"></script>' +
        '<script defer src="deferred.js"></script><script type="module" src="main.js"></script></head>' +
        '<body><h1 id="card">before</h1><script src="client.js"></script>' +
        '<a id="next" href="next.html">next</a><a id="child" href="frame-owner.html">child</a>' +
        '<a id="external" href="'+outside+'/outside">external</a></body></html>',
      'card.css':'#card {width: 237px; height:40px; background:blue}',
      'start.js':"globalThis.sequence=['classic:'+document.readyState];" +
        "document.addEventListener('DOMContentLoaded',()=>sequence.push('dcl:'+document.readyState));" +
        "addEventListener('load',()=>sequence.push('load:'+document.readyState))",
      'deferred.js':"sequence.push('defer:'+document.readyState);document.getElementById('card').textContent='verified'",
      'main.js':"import {label} from './dep.js';sequence.push(label+':'+document.readyState);" +
        "globalThis.moduleGrant=typeof __dp_domport_haptics_v1_m1",
      'dep.js':"sequence.push('dependency');export const label='module'",
      // An intentionally denied parser script would make this entry
      // ineligible for initialization. Probe the same document's policy
      // from an allowed script without making this a startup obligation.
      'client.js':client.outputFiles[0].text + `
        if(document.getElementById('card')) {
          const probe=document.createElement('script')
          probe.id='denied-probe'
          probe.textContent='globalThis.inlineRan=true'
          document.head.appendChild(probe)
          globalThis.probeInserted=document.getElementById('denied-probe')===probe
        }`,
      'api.json':'{"source":"private static file"}',
      // Bigger than the entire response channel. A stalled document must
      // keep its exact signed input charged, even before polling any bytes.
      'charged-a.js':"globalThis.ranA=true;".padEnd(131072, ' '),
      'charged-b.js':"globalThis.ranB=true;".padEnd(131072, ' '),
      'next.html':'<!doctype html><body><article id="second">pinned next</article><script src="client.js"></script></body>',
      'frame-owner.html':'<!doctype html><body><script src="listener.js"></script><iframe id="embedded" src="frame.html?route=child"></iframe></body>',
      'listener.js':"globalThis.received=[];addEventListener('message',e=>received.push(e.data))",
      'inline-source.js':"parent.postMessage('unexpected-package','*')",
      'frame.html':'<!doctype html><body><p id="mark">before</p>' +
        '<form action="frame.html"><input name="route" value="child"></form><script src="frame.js"></script></body>',
      'frame-confirm.js':"parent.postMessage('unexpected-package','*')",
      'frame.js':"document.getElementById('mark').textContent='pinned';" +
        "parent.postMessage(typeof parent.__dp_domport_haptics_v1_m1==='undefined' && " +
        "typeof parent.document==='undefined' && typeof __dp_domport_haptics_v1_m1==='undefined'?'pinned-frame':'leak','*');" +
        "addEventListener('message',e=>{if(e.data==='submit'){document.querySelector('form').requestSubmit();return}" +
        "e.source.postMessage(e.data==='check' && " +
        "typeof e.source.__dp_domport_haptics_v1_m1==='undefined'?'safe-reply':'leak','*')})",
    }
    for (const [path,bytes] of Object.entries(files)) await ctx.put(path,bytes)
    const host = {...ctx.host,origin}
    const requires = {format:1,features:[{id:'domport.haptics',major:1,minMinor:0,required:true,methods:[1]}]}
    // Both the normal and opaque iframe use this exact response. An
    // explicit script origin keeps CSP from preempting the lease check.
    const framePolicy = policy.replace("script-src 'self'", 'script-src ' + origin)
    const headers=Object.fromEntries(Object.keys(files).filter(p=>p.endsWith('.html'))
      .map(p=>[p,[['content-security-policy',p==='frame.html'?framePolicy:policy],['x-content-type-options','nosniff']]]))
    release = await ctx.build({host,release:{...ctx.release,origin,requires,firstScreen:['frame-owner.html']},headers})
    assert(release.manifest.files.find(file=>file.path==='frame.html').queries.includes('?route=child'))
    const bundledPath = join(ctx.directory,'bundled.dpk')
    await writeFile(bundledPath,release.bytes,{flag:'wx'})
    const config={format:1,...baseline,origin,account:'isolation',target:'ios',
      registrations:[{capability:'domport.haptics',id:1,major:1,minor:0,access:'allowed'}],
      signingKey:key(ctx.publicKey),approvalKey:key(ctx.rollback.publicKey),
      localKey:randomBytes(32).toString('hex'),quota:16<<20,directory:join(ctx.directory,'store'),
      bundle:release.sha256,bundledPath}
    // No update endpoint is configured. The static origin is a tripwire
    // until the test deliberately requests the ordinary URL.
    console.log(JSON.stringify({config,ca:ca.toString(),rotated:key(generateKeyPairSync('ed25519').publicKey)}))
    process.stdin.resume()
    await once(process.stdin,'end')
    console.log(JSON.stringify(log))
  } finally { shutdown(web);shutdown(external) }
})
