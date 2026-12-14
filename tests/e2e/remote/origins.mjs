import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifyHTTP, verifyWalk } from '../wordpress/verify.mjs'
import { verifyRecording } from '../wordpress/recordings.mjs'
import { artifact, digest, fullStages, matrix, validateProof } from '../../harness/evidence.mjs'

const {wordpress:{layouts}}=JSON.parse(readFileSync(new URL('../../../contracts/matrix/sites.json', import.meta.url)))
const frameworks = ['react-client','react-hydrate','vue-client','vue-hydrate']

// Reserve eight distinct unprivileged ports below the OS ephemeral ranges.
// A busy port fails the bind. Never adopt an existing listener or silently
// select another origin. Run the two platforms sequentially on one machine.
export function originPlan({stage,sha,paired}) {
  if (!fullStages.includes(stage) && !paired) return
  assert.match(sha,/^[0-9a-f]{40}$/)
  const seed = digest('domport-sites/'+stage+'/'+sha)
  const start = 24000 + 8*(parseInt(seed.slice(0,8),16)%900)
  return {
    plain:{port:start,streamId:seed.slice(8,32)},frameworks:start+1,
    wordpress:Object.fromEntries(matrix.wordpressCases.map((key,index)=>[key,start+2+index]))
  }
}

export function endpoints(settings) {
  const plan = originPlan(settings)
  assert(plan,'Paired URL verification requires paired or acceptance runs')
  const plain = 'http://127.0.0.1:'+plan.plain.port
  const apps = 'http://127.0.0.1:'+plan.frameworks
  return {
    plain:plain+'/',stream:plain+'/stream/'+plan.plain.streamId,
    frameworks:Object.fromEntries(frameworks.map(name=>[name,apps+'/'+name+'/'])),
    wordpress:Object.fromEntries(matrix.wordpressCases.map(key=>{
      const [home,core]=layouts[key.split('-')[1]]
      const base='https://127.0.0.1:'+plan.wordpress[key]
      return [key,{url:base+home,core:base+core}]
    }))
  }
}

const only = rows => {
  assert.equal(rows.length,1,'Missing or duplicate URL evidence')
  return rows[0]
}
function at(frames,label,url) {
  const {page} = only(frames.filter(row=>row.label===label))
  const {origin,pathname}=new URL(url)
  assert.deepEqual(page.address,{origin,path:pathname,fragment:'',query:[]})
  assert(page.viewCount>1 && page.webViews===0 && page.revision>0)
}

export function verifyOrigins(settings,observations) {
  const {sha,stage,out,platform}=settings
  const {plain,counters,wordpress}=observations
  const expected=endpoints(settings)
  assert.equal(sha,observations.sha)
  assert.equal(stage,observations.stage)
  assert.equal(platform,observations.platform)
  assert.equal(plain.length,2)
  assert.equal(counters.length,8)
  assert.equal(wordpress.length,24)
  const file = ref => {
    const data=artifact(out,ref.path)
    assert.equal(digest(data),ref.sha256)
    return JSON.parse(data)
  }
  for (const kind of ['native','rn']) {
    const key=platform+'-'+kind
    const adapter=kind==='rn' ? 'rn-'+platform : platform==='ios' ? 'uikit' : 'android-view'
    const control=name=>JSON.parse(artifact(out,'controls/'+key+'/'+name+'.json'))
    const main=only(plain.filter(row=>row.key===key))
    const log=control('plain')
    assert.equal(main.url,expected.plain)
    assert.equal(main.stream,expected.stream)
    at(log.frames,'index',expected.plain)
    at(log.frames,'early',expected.stream)
    at(log.frames,'eof',expected.stream)
    for (const [name,url] of Object.entries(expected.frameworks)) {
      assert.equal(only(counters.filter(row=>row.key===key && row.name===name)).url,url)
      const trace=control(name)
      assert.equal(trace.url,url)
      at(trace.frames,'initial',url)
      at(trace.frames,'count-2',url)
    }
    for (const [name,urls] of Object.entries(expected.wordpress)) {
      const captures = {}
      let audits
      for (const mode of matrix.wordpressModes) {
        const row=only(wordpress.filter(r=>r.case===name && r.adapter===adapter && r.mode===mode))
        assert.equal(row.url,urls.url)
        const proof=file(row.proof)
        validateProof(out,proof,{sha,stage,platform,case:name,mode,check:'wordpress'})
        assert.equal(proof.url,urls.url)
        assert.equal(proof.adapter,adapter)
        const input=file(proof.input)
        assert.equal(input.url,urls.url)
        assert.equal(input.core,urls.core)
        const views=file(proof.hierarchy)
        const logs=file(proof.log)
        assert.equal(logs.length,2)
        assert(views.every(frame=>typeof frame.scripting==='boolean'))
        const responses=file(proof.responses)
        const reports=file(proof.recording)
        assert.equal(responses.length,2)
        assert.equal(reports.length,2)
        if (audits) assert.deepEqual(reports,audits)
        else audits=reports
        captures[mode]=[false,true].map((scripting,index)=>{
          const frames=views.filter(v=>v.scripting===scripting)
          at(frames,'home',urls.url)
          const observation={frames,events:logs[index]}
          const site={key:name,origin:new URL(urls.url).origin,url:urls.url,coreURL:urls.core}
          const visit={responses:responses[index],observation}
          verifyHTTP(visit,site,scripting)
          verifyWalk(observation,site,scripting)
          return visit
        })
      }
      for (const index of [0,1]) {
        const audit = verifyRecording(captures.live[index],captures.replay[index],new URL(urls.url).origin)
        assert.deepEqual(audits[index],audit,'Archived HTTP audit mismatch')
      }
    }
  }
  return expected
}
