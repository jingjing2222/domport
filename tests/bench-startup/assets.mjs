import { createHash, X509Certificate, createPrivateKey } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { channelPath, packagePath, publicKeyBytes, signChannel } from '../../packages/ota/index.js'
import { baseline, identity, withBuild } from '../ota/pack/fixture.mjs'

export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function screen(version) {
  const width=260-20*version
  const code=version===4 ? 'throw Error("startup failed")' :
    'const card=document.getElementById("card");'+
    'if(card.offsetWidth!=='+width+')throw Error("wrong initial width");'+
    'card.addEventListener("click",()=>{card.style.width="'+(width-50)+'px";'+
    'card.style.backgroundColor="#ffaa00";'+
    'if(card.offsetWidth!=='+(width-50)+')throw Error("wrong response width")})'
  return Buffer.from('<!doctype html><html><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<link rel="icon" href="data:,"><title>Card</title></head><body style="margin:0;background-color:white">'+
    '<div id="card" style="display:block;touch-action:manipulation;width:'+width+
    'px;height:48px;background-color:#0066ff"></div><script>'+code+'</script></body></html>')
}

// All credentials here are fresh ephemeral fixture material. Only the leaf key
// used by the loopback listener is copied into the temporary test application.
// Neither signing keys nor CA private keys leave the generation directory.
export async function materialize(assets,plan) {
  await mkdir(assets,{mode:0o700})
  const save=(name,bytes)=>writeFile(join(assets,name),bytes,{flag:'wx',mode:0o600})
  const json=(name,value)=>save(name,JSON.stringify(value))
  await json('plan.json',plan)
  let evidence
  await withBuild(async ctx=>{
    const {ca,tls}=await identity(ctx.directory)
    await rm(ctx.dist,{recursive:true})
    let channel,path,bundle
    const payloads=[]
    for (const version of [1,2,3,4]) {
      const bytes=screen(version)
      await ctx.put('index.html',bytes)
      const release=await ctx.build({release:{...ctx.release,version},headers:{'index.html':[
        ['content-security-policy',"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"]
      ]}})
      await save('v'+version+'.dpk',release.bytes)
      await save('card'+version+'.html',bytes)
      payloads.push({version,html:digest(bytes),package:release.sha256,size:release.bytes.length})
      if(version===1)bundle=release.sha256
      if(version===2){
        path=packagePath(release.sha256)
        channel=signChannel(release,ctx)
        await save('stable.dpc',channel)
      }
    }
    await json('config.json',{format:1,...baseline,account:'bench',target:plan.platform,registrations:[],
      signingKey:publicKeyBytes(ctx.publicKey).toString('hex'),
      approvalKey:publicKeyBytes(ctx.rollback.publicKey).toString('hex'),
      quota:16<<20,bundle})
    await json('server.json',{ca:ca.toString(),cert:new X509Certificate(tls.cert).raw.toString('base64'),
      key:createPrivateKey(tls.key).export({format:'der',type:'pkcs8'}).toString('base64'),
      channelPath:channelPath(ctx.host),packagePath:path,payloads})
    evidence={payloads,channel:digest(channel),channelPath:channelPath(ctx.host),packagePath:path,certificate:digest(tls.cert)}
  })
  return evidence
}
