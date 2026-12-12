// Exercise the deployment package over real TLS. Intercept selected requests
// at the listener to control availability, invalid responses and byte cuts.
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { identity, withBuild } from '../pack/fixture.mjs'
import { approveRollback, channelPath, deployment, packagePath, publicKeyBytes, signChannel } from '../../../packages/ota/index.js'
import { digest, seal, unseal } from '../../../packages/ota/format.js'

export async function withServer(directory, run) {
  await withBuild(async ctx => {
    const { tls, ca } = await identity(ctx.directory)
    const { server, publish } = deployment({ tls, ...ctx, rollbackKey: ctx.rollback.publicKey })
    const make = async version => {
      await ctx.put('index.html','<!doctype html><meta charset="UTF-8"><h1>Catalog '+version+'</h1><script src="page.js"></script>')
      await ctx.put('page.js', 'globalThis.revision='+version+';globalThis.starts=(globalThis.starts||0)+1;'+
        'globalThis.editor=document.createElement("input");document.body.appendChild(editor);'+
        'editor.value="";globalThis.edits=0;editor.addEventListener("input",()=>edits++);')
      await ctx.put('lazy.js', 'globalThis.lazyRevision='+version+';')
      await ctx.put('data.bin', Buffer.alloc(270000, version))
      return ctx.build({ release: { ...ctx.release, version } })
    }
    const one = await make(1), two = await make(2)
    const first = signChannel(one,ctx), second = signChannel(two,ctx)
    publish(one.bytes, first)
    publish(two.bytes, second)
    const record = unseal('DPC1',second,ctx.publicKey).value
    const announce = fields => seal('DPC1',{...record,...fields},ctx.privateKey)
    const {value:index,payload} = unseal('DPK1',two.bytes,ctx.publicKey,true)
    const otherOS = Buffer.concat([seal('DPK1',{...index,targets:['ios']},ctx.privateKey),two.bytes.subarray(payload)])
    const now = Math.floor(Date.now()/1000)
    const rollback = expires => signChannel(one,{...ctx, approval:approveRollback(two,one,{
      privateKey:ctx.rollback.privateKey, notBefore:now-60, expires
    })})
    const records = new Map([
      ['wrong-app',announce({app:'another'})],['wrong-origin',announce({origin:'https://other.test'})],
      ['wrong-channel',announce({channel:'preview'})],['wrong-mount',announce({mount:'/admin/'})],
      ['wrong-engine',announce({engine:'0.2.0'})],['wrong-abi',announce({abi:44})],
      ['wrong-os',announce({sha256:digest(otherOS),size:otherOS.length})],
      ['malformed',announce({sha256:'none'})],['oversized',announce({size:1<<30})],
      ['downgrade',first],['rollback',rollback(now+1800)],['expired',rollback(now-1)]
    ])
    const bad = Buffer.from(second)
    bad[bad.length-1] ^= 1
    records.set('signature',bad)
    const bytes = Buffer.from(two.bytes)
    bytes[bytes.length-1] ^= 1
    const path = channelPath(ctx.host)
    const serve = server.listeners('request')[0]
    server.removeListener('request',serve)
    let mode='normal', events=[], pending
    function control(command) {
      if (command==='stats') return events
      if (command==='release') {
        const finish = pending
        pending = undefined
        if (!finish) throw Error('No held response')
        mode='normal'
        finish()
      } else {
        mode=command
        events=[]
        pending=undefined
      }
      return true
    }
    server.on('request',(req,res)=>{
      const isChannel=req.url===path
      const {range, 'if-range':ifRange,'if-none-match':ifNoneMatch}=req.headers
      const event={kind:isChannel?'channel':'package',range,ifRange,ifNoneMatch}
      events.push(event)
      res.on('finish',()=>event.status=res.statusCode)
      if (req.method!=='GET' || req.headers['accept-encoding']!=='identity' || req.headers.cookie || req.headers.authorization) {
        return res.writeHead(400).end()
      }
      const respond=(data,kind,type='application/vnd.domport.'+kind,etag=digest(data))=>{
        res.writeHead(200,{'content-type':type,'content-length':data.length,etag:'"'+etag+'"'})
        res.end(data)
      }
      if (isChannel) {
        if (mode==='delay') { pending=()=>serve(req,res); return }
        if (mode==='redirect') return res.writeHead(307,{location:'/outside'}).end()
        if (mode==='retry' && events.length===1 || mode==='failed') return res.writeHead(503).end()
        if (mode==='unexpected-304') return res.writeHead(304,{etag:'"unexpected"'}).end()
        if (mode==='wrong-type') return respond(second,'channel','text/html')
        if (records.has(mode)) return respond(records.get(mode),'channel')
      } else {
        if (mode==='wrong-os' && req.url===packagePath(digest(otherOS))) return respond(otherOS,'package')
        if (mode==='tampered') return respond(bytes,'package',undefined,two.sha256)
        if (mode==='wrong-etag') return respond(two.bytes,'package',undefined,one.sha256)
        if (mode==='short-length') return respond(two.bytes.subarray(0,256),'package',undefined,two.sha256)
        if (mode==='ignored-range' && range) delete req.headers.range
        if (mode==='bad-range' && range) {
          return res.writeHead(206,{'content-range':'bytes 2-10/11'}).end('corrupted')
        }
        if (['partial','disconnect','interrupted'].includes(mode) && (!range || mode==='interrupted')) {
          const offset=range ? Number(range.match(/^bytes=(\d+)-$/)[1]) : 0
          const headers={'content-type':'application/vnd.domport.package','content-length':two.bytes.length-offset,etag:'"'+two.sha256+'"'}
          if (offset) headers['content-range']='bytes '+offset+'-'+(two.bytes.length-1)+'/'+two.bytes.length
          res.writeHead(offset?206:200,headers)
          res.write(two.bytes.subarray(offset,offset+32768))
          if (mode!=='partial') setTimeout(()=>res.destroy(),30)
          return
        }
      }
      serve(req,res)
    })
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const port=server.address().port
    try {
      for (const [name,data] of Object.entries({
        'root.pem':ca,'endpoint':'https://127.0.0.1:'+port,
        'signing.pub':publicKeyBytes(ctx.publicKey),'approval.pub':publicKeyBytes(ctx.rollback.publicKey),
        '1.dpk':one.bytes
      })) await writeFile(join(directory,name),data,{flag:'wx'})
      await run({port, control, one:one.sha256, two:two.sha256})
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  await withServer(process.argv[2], async ({control})=>{
    const input=createInterface({input:process.stdin})
    console.log(JSON.stringify(true))
    for await (const command of input) console.log(JSON.stringify(control(command)))
  })
}
