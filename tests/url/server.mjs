// The same unmodified website drives the browser, Rust and both SDKs.
import { createServer } from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { identity } from '../ota/pack/fixture.mjs'

const html = (title,markup='')=>'<!doctype html><html><head><meta charset="utf-8"><title>'+title+
  '</title></head><body style="margin:0;background-color:white">'+
  (markup || '<div id="title" style="display:block;width:240px;height:48px;background-color:#ffaa00">'+title+'</div>')+
  '</body></html>'
const home = html('Home',
  '<a id="link" href="next" style="display:block;width:240px;height:48px;background-color:#0066ff">Next page</a>'+
  '<form id="form" method="post" action="/submit" style="margin:0;display:block">'+
  '<input type="hidden" name="answer" value="42" style="display:none">'+
  '<button id="submit" type="submit" style="display:block;width:240px;height:48px;background-color:#00aa55">Submit</button></form>'+
  '<a href="#marker" id="fragment" style="display:block;width:240px;height:48px">Jump</a>'+
  '<div id="marker">Home</div>'+
  '<script>document.getElementById("marker").setAttribute("data-resolved",location.pathname);'+
  'if(typeof __dp_domport_haptics_v1_m1==="function"){'+
  'document.getElementById("marker").textContent="Unexpected grant";__dp_domport_haptics_v1_m1()}</script>')

export async function withServer(run, {holdNext=false,onStart,onSlow}={}) {
  const dir=await mkdtemp(join(tmpdir(),'domport-url-'))
  let server
  try{
    const {ca,tls}=await identity(dir)
    const logs=[]
    let failed=false
    const truncated=new Set()
    server=createServer(tls,async (req,res)=>{
      const chunks=[]
      try{
        for await(const chunk of req)chunks.push(chunk)
        const row={url:req.url,method:req.method,cookie:req.headers.cookie??'',body:Buffer.concat(chunks).toString()}
        logs.push(row)
        const path=new URL(req.url,'https://example.invalid').pathname
        const page=(text,status=200)=>{
          res.writeHead(status,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'})
          res.end(text)
        }
        switch(path){
          case '/start':
            onStart?.()
            res.writeHead(302,{location:'/folder/home','set-cookie':'session=visit; Path=/; Secure; HttpOnly; SameSite=Lax'})
            return res.end()
          case '/folder/home':return page(home)
          case '/timer':return page(html('Timer',
            '<script>globalThis.fired=false; setTimeout(()=>{fired=true},10000)</script>'))
          case '/get-fragment':return page(html('GET fragment',
            '<form id="target" method="get" action="#result"><button id="send">Send</button></form>'))
          case '/owners':return page(html('Owners',
            '<input form="primary" name="external" value="one">'+
            '<form id="primary" action="/owned" method="post">'+
            '<input form="other" name="foreign" value="private">'+
            '<input name="local" value="two">'+
            '<button id="invalid" form="absent">Invalid</button></form>'+
            '<form id="other"><button id="foreign">Other</button></form>'+
            '<button id="outside" name="submitter" value="three" form="primary">Submit</button>'))
          case '/owned':return page(html('Owner result'),
            row.method==='POST'&&row.body==='external=one&local=two&submitter=three'?200:409)
          case '/held':
          case '/folder/next':
            if(path==='/held'||holdNext){
              holdNext=false
              res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'})
              res.write('<!doctype html><html><body style="margin:0"><div id="title" '+
                'style="display:block;width:200px;height:48px;background-color:#ff8800">Next page</div>')
              return setTimeout(()=>{if(!res.destroyed)res.end('</body></html>')},1800)
            }
            return page(html('Next page','<div id="title" style="display:block;width:200px;height:48px;background-color:#ff8800">Next page</div>'))
          case '/submit':return row.method==='POST'&&row.body==='answer=42'&&row.cookie.includes('session=visit')
            ?page(html('Submitted')):page(html('Invalid form'),403)
          case '/slow':
            await onSlow?.()
            return setTimeout(()=>{if(!res.destroyed)page(html('Stale'))},900)
          case '/no-content':res.writeHead(204);return res.end()
          case '/download':res.writeHead(200,{'content-disposition':'attachment; filename="note.html"','content-type':'text/html'});return res.end(html('Download'))
          case '/post-before':
            res.setHeader('referrer-policy','origin')
            return page(html('Send', '<form action="/interrupted-post" method="POST">'+
              '<input type="hidden" name="order" value="27"><button id="post">Send</button></form>'))
          case '/interrupted':
          case '/interrupted-state':
          case '/interrupted-post':
            if(path==='/interrupted-post'){
              const source='https://'+req.headers.host+'/'
              if(row.method!=='POST'||row.body!=='order=27'||req.headers.referer!==source)
                return page(html('Wrong initiating context'),409)
              res.setHeader('content-security-policy',"form-action 'none'")
              res.setHeader('referrer-policy','no-referrer')
            }
            if(truncated.has(path))return page(html('Body recovered'))
            truncated.add(path)
            res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','content-length':4096})
            res.write('<!doctype html><html><body>Partial')
            return setTimeout(()=>res.destroy(),80)
          case '/fail-once':if(!failed){failed=true;return res.destroy()}return page(html('Recovered'))
          case '/blocked-script':res.setHeader('content-security-policy',"script-src 'none'");return page(home)
          case '/missing':return page(html('Missing'),404)
          default:return page(html('Unknown'),404)
        }
      }catch(error){res.destroy(error)}
    })
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    const port=server.address().port
    return await run({port,baseUrl:'https://127.0.0.1:'+port,ca:ca.toString(),logs})
  }finally{
    if(server){server.close();server.closeAllConnections()}
    await rm(dir,{recursive:true,force:true})
  }
}
if(fileURLToPath(import.meta.url)===process.argv[1]){
  await withServer(async({baseUrl,ca})=>{
    process.stdout.write(JSON.stringify({baseUrl,ca})+'\n')
    for await(const _ of process.stdin)break
  })
}
