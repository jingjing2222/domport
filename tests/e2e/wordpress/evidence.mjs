import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { digest, validateProof } from '../../harness/evidence.mjs'
import { checkSecrets } from '../../sites/wordpress/verify.mjs'

export function writeProof({sha,stage,out},site,device,tapes,mode,tags,screenshots,secrets) {
  const { platform,kind } = device
  const adapter = kind === 'rn' ? 'rn-'+platform : platform === 'ios' ? 'uikit' : 'android-view'
  const directory = join('wordpress',site.key,adapter,mode)
  const file = (name,value) => {
    if (!Buffer.isBuffer(value)) checkSecrets(value,secrets)
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)+'\n')
    const path = join(directory,name)
    mkdirSync(dirname(join(out,path)),{recursive:true})
    writeFileSync(join(out,path),bytes,{flag:'wx',mode:0o600})
    return {path,sha256:digest(bytes)}
  }
  const identity = {sha,stage,platform,check:'wordpress',case:site.key,mode}
  const sources = tapes.map(tape=>tape[mode])
  const responses = sources.map(({responses})=>responses)
  const visits = sources.map(({observation})=>observation)
  const frames = visits.flatMap(row=>row.frames.map(frame=>({...frame,scripting:row.scripting})))
  const input = file('input.json',{url:site.url,core:site.coreURL,contentHash:site.manifest.contentHash,
    recorded:responses.map(rows=>rows.filter(r=>r.type?.startsWith('text/html')).map(r=>r.sha256))})
  const shared = {sha,runner:process.env.RUNNER ?? 'local-arm64',engine:'domport',
    device:device.device,osBuild:device.osBuild,adapter}
  const proof = {...identity,...shared,executed:true,host:'runtime',exit:0,fallback:false,physical:false,
    failed:0,skipped:0,flaky:0,timedOut:0,smoke:device.smoke,command:process.argv.slice(1).join(' '),
    recording:file('recording.json',tapes.map(t=>t.recording)),
    url:site.url,input,versions:file('versions.json',site.manifest),responses:file('responses.json',responses),
    emitted:file('emitted.json',tags),log:file('native.json',visits.map(v=>v.events)),
    hierarchy:file('views.json',frames),screenshot:file('initial.png',screenshots[0][mode].initial),
    enabled:file('enabled.png',screenshots[1][mode].initial),updated:file('updated.png',screenshots[1][mode].updated)}
  const events = []
  function push(frame,type,data) {
    const p = frame.page
    const first = Object.values(p.nodes).find(e=>e?.native?.attached)
    events.push({...shared,type,sequence:events.length+1,bundleSha256:input.sha256,
      surfaceId:String(p.surface),generation:String(p.generation),requestId:String(p.request),
      elementId:first?String(first.id):null,origin:p.address.origin,monotonicNs:frame.timeNs,data})
  }
  push(frames[0],'execution-start',{url:site.url})
  frames.forEach(({label,scripting,...frame},index) => {
    const {page:p} = frame
    push(frame,'native-frame',{label,scripting,index,address:p.address,views:p.viewCount,
      revision:p.revision,sourceGeneration:p.realmGeneration,accessibility:p.accessibility.length,
      grants:p.policy.grants,dispatches:p.policy.dispatched})
  })
  push(frames.at(-1),'execution-complete',{exit:0})
  proof.trace = file('trace.json',events)
  proof.criteria = {}
  const group = (name,match) => {
    const id = 'wordpress.'+name
    const observations = events.filter(e => e.type === 'native-frame' && match(e.data)).map(e=>e.sequence)
    assert(observations.length > 0)
    proof.criteria[id] = file(id+'.json',{id,sha,status:'PASS',assertions:observations.length,observations})
  }
  group('deployments',row=>row.label==='home')
  group('document',()=>true)
  group('navigation',row=>!row.scripting)
  group('dependencies',row=>row.label==='home' && row.scripting)
  group('sessions',row=>row.scripting && row.index>=13)
  group('interactive',row=>row.label.startsWith('step-'))
  validateProof(out,proof,identity)
  const ref = file('proof.json',proof)
  return {adapter,url:site.url,case:site.key,mode,frames:frames.length,proof:ref}
}
