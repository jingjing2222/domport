import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,symlinkSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import test from 'node:test'
import { digest,matrix } from '../../harness/evidence.mjs'
import { assertScrollWindow } from '../remote/scroll-window.mjs'
import { remote,store,verifyEventHistory,verifyFrameLinks,verifyIndependentCapture,verifyOrderPainting,verifyRemotePair,verifyScriptComparison,verifyWordpressPackets } from './remote.mjs'

const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const stage='w13'
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'domport-remote-validation-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const out=join(dir,'ios')
  mkdirSync(out)
  return {dir,settings:{sha,stage,out,platform:'ios',verifyOnly:true}}
}
function save(path,object) {
  mkdirSync(dirname(path),{recursive:true})
  writeFileSync(path,JSON.stringify(object)+'\n',{flag:'wx'})
}

test('Android scroll evidence keeps the viewport and tap inside the visible window',()=>{
  const frame={width:1080,height:2005,page:{
    androidBounds:{window:[0,142,1080,2361],host:[0,356,1080,2361]},
    nodes:{'#end':{native:{x:21,y:2330,w:91,h:57,cx:66,cy:2345,attached:true,visible:true}}}
  }}
  const first=assertScrollWindow(frame,'#end')
  assert.deepEqual(first,frame.page.androidBounds)
  assert.deepEqual(assertScrollWindow(structuredClone(frame),'#end',first),first)
  for(const change of [
    f=>{delete f.page.androidBounds},f=>{f.page.androidBounds.window[3]--},
    f=>{f.height++},f=>{f.width--},f=>{f.page.androidBounds.host[1]--},
    f=>{f.page.androidBounds.window[0]=1},f=>{f.page.androidBounds.window[1]=357},
    f=>{f.page.androidBounds.window[2]--},f=>{f.page.androidBounds.window.push(0)},
    f=>{f.height=2068;f.page.androidBounds.host[3]=2424},
  ]) {
    const invalid=structuredClone(frame)
    change(invalid)
    assert.throws(()=>assertScrollWindow(invalid,'#end'))
  }
  for(const changed of [{x:21.5},{cx:113},{cx:20},{cy:2361},{cy:2329},{visible:false},
    {attached:false},{w:0},{h:0},{y:2361,cy:2361}]) {
    const invalid=structuredClone(frame)
    Object.assign(invalid.page.nodes['#end'].native,changed)
    assert.throws(()=>assertScrollWindow(invalid,'#end'))
  }
  const moved=structuredClone(frame)
  moved.page.androidBounds.host=[0,355,1080,2360]
  assert.throws(()=>assertScrollWindow(moved,'#end',first))
})

test('shared suite receipts can live directly in their directory without permitting escapes or replacements', t => {
  const {settings:{out},dir}=fixture(t)
  const bytes=Buffer.from(JSON.stringify({stage,sha})+'\n')
  const file='execution.json'
  const ref={path:file,sha256:digest(bytes)}
  let reason
  try {
    store(out,file,bytes,true)
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error
    reason=error.message
  }
  // The root itself is a valid parent. Only the absent file should fail.
  assert.equal(reason,'Missing checkpoint '+file)
  assert(!existsSync(join(out,file)))
  assert.deepEqual(store(out,file,bytes),ref)
  assert.deepEqual(store(out,file,bytes,true),ref)
  assert.throws(()=>store(out,file,Buffer.from('other')),/Conflicting checkpoint/)
  assert.deepEqual(store(out,file,bytes,true),ref)
  assert.deepEqual(store(out,'inner/'+file,bytes),{...ref,path:'inner/'+file})
  assert.throws(()=>store(out,'.',bytes))
  assert.throws(()=>store(out,'../'+file,bytes))
  symlinkSync(dir,join(out,'away'),'dir')
  assert.throws(()=>store(out,'away/new/'+file,bytes),/Outside evidence root/)
  assert(!existsSync(join(dir,file)))
  assert(!existsSync(join(dir,'new')))
})

test('unexecuted stages stay explicit and verification starts no device or browser',async t=>{
  const {settings,dir}=fixture(t)
  const {wordpress,loadingOrder}=await remote(settings)
  assert.equal(wordpress.status,'NOT RUN')
  assert.equal(loadingOrder.status,'NOT RUN')
  assert.deepEqual(loadingOrder.sources.S08.command,['node','packages/cli/bin.mjs','sites','--stage',stage,
    '--target','ios','--sha',sha,'--output',join('remote','suites','S08'),'--paired'])
  assert.deepEqual(Object.keys(wordpress.cases),matrix.wordpressCases)
  for(const site of Object.values(wordpress.cases))
    for(const mode of matrix.wordpressModes) assert.equal(site.modes[mode].status,'NOT RUN')
  assert.deepEqual(Object.keys(loadingOrder.sources),['S02','S03','S04','S05','S07','S08'])
  const paired=await verifyRemotePair({sha,stage,ios:settings.out,android:join(dir,'android')})
  assert.equal(paired.status,'NOT RUN')
  assert.deepEqual(readdirSync(settings.out),[])
  assert(!existsSync(join(dir,'android')))
})

test('wrong revision, stage and platform fail closed before execution',async t=>{
  const {settings}=fixture(t)
  await assert.rejects(remote({...settings,sha:'0'.repeat(40)}),/Candidate revision changed/)
  await assert.rejects(remote({...settings,stage:'adhoc'}))
  await assert.rejects(remote({...settings,platform:'shared'}))
  const folder=join(settings.out,'remote','suites')
  save(join(folder,'S06','result.json'),{sha,status:'BLOCKED',stage:'candidate',platform:'ios'})
  save(join(folder,'S07','result.json'),{sha,status:'BLOCKED',stage,platform:'android'})
  save(join(folder,'S08','result.json'),{sha:'0'.repeat(40),status:'BLOCKED',stage,platform:'ios'})
  const {wordpress,loadingOrder}=await remote(settings)
  for (const source of [wordpress.sources.S06,loadingOrder.sources.S07,loadingOrder.sources.S08])
    assert.equal(source.status,'FAIL')
  assert.equal(wordpress.status,'FAIL')
  assert.equal(loadingOrder.status,'FAIL')
  assert(!existsSync(join(settings.out,'remote','index.json')))
})

test('a blocked reference and a missing product keep separate results',async t=>{
  const {settings}=fixture(t)
  const ref=join(settings.out,'remote','suites','S06','result.json')
  save(ref,{sha,stage,platform:'ios',status:'BLOCKED',point:['provision']})
  const checks=await remote(settings)
  assert.equal(checks.wordpress.status,'BLOCKED')
  assert.equal(checks.wordpress.sources.S06.status,'BLOCKED')
  assert.equal(checks.wordpress.sources.S08.status,'NOT RUN')
  assert.equal(checks.loadingOrder.status,'NOT RUN')
  assert(!existsSync(join(settings.out,'remote','index.json')))
})

test('a reference directory cannot escape the OS archive through a link',async t=>{
  const {dir,settings}=fixture(t)
  const outside=join(dir,'outside')
  save(join(outside,'result.json'),{sha,stage,platform:'ios',status:'BLOCKED'})
  const referenceOut=join(settings.out,'external')
  symlinkSync(outside,referenceOut,'dir')
  const checks=await remote({...settings,referenceOut})
  assert.equal(checks.loadingOrder.sources.S07.status,'FAIL')
  assert.equal(checks.wordpress.status,'NOT RUN')
})

test('a partial run is not retried or mistaken for an existing pass',async t=>{
  const {settings}=fixture(t)
  for(const id of ['S02','S03','S04','S05','S06','S07','S08']) {
    const label=['S02','S03','S04'].includes(id)?'shared':'suites'
    mkdirSync(join(settings.out,'remote',label,id),{recursive:true})
  }
  const first=await remote({...settings,verifyOnly:false})
  const repeat=await remote({...settings,verifyOnly:false})
  assert.deepEqual(first,repeat)
  assert.equal(first.loadingOrder.status,'NOT RUN')
  assert.equal(first.wordpress.status,'NOT RUN')
  assert.deepEqual(readdirSync(join(settings.out,'remote','suites')).sort(),['S05','S06','S07','S08'])
  assert.deepEqual(readdirSync(join(settings.out,'remote','shared')).sort(),['S02','S03','S04'])
})

test('a full-stage site receipt must bind the CLI to the measured evidence',async t=>{
  const {settings}=fixture(t)
  const dir=join(settings.out,'remote','suites','S08')
  const identity={sha,stage,platform:'ios',smoke:false}
  save(join(dir,'result.json'),{...identity,status:'PASS',evidence:'observations.json'})
  save(join(dir,'observations.json'),identity)
  for(const forged of [false,true]){
    if (forged) save(join(dir,'sites-cli.json'),{protocol:1,sha,stage,platform:'ios',command:'sites'})
    const checks=await remote(settings)
    assert.equal(checks.wordpress.sources.S08.status,'FAIL')
    assert.equal(checks.loadingOrder.sources.S08.status,'FAIL')
    assert(!existsSync(join(settings.out,'remote','index.json')))
  }
})


// Validator-only controls. Keep async scripts unordered unless a real resource
// barrier or an execution requirement establishes the dependency.
function rejectPackets(rows,message) {
  assert.throws(()=>verifyWordpressPackets(rows),{
    code:'ERR_ASSERTION',message:new RegExp('^'+message+'(?:\\n|$)')
  })
}

test('WordPress archives bind an empty digest and a conditional 304 to the body size',()=>{
  const response={status:304,method:'GET',path:'/wp-includes/app.js',capture:{route:1,shareable:true,conditional:true},
    bytes:0,sha256:digest(''),schedule:[]}
  const one={...response,status:200,bytes:1,sha256:digest('a'),schedule:[{offset:0,size:1,atMs:0}]}
  verifyWordpressPackets([one,response,one])
  const private304={...response,method:'HEAD',capture:{...response.capture,shareable:false}}
  verifyWordpressPackets([private304])
  verifyWordpressPackets([{...response,status:204,capture:{route:2,shareable:false,conditional:false}}])
  const reject=(row,message)=>rejectPackets([row],message)
  reject({...private304,method:'POST'},'Unexpected method for a 304 response')
  reject({...one,status:304},'A 304 has no response body')
  reject({...response,capture:{...response.capture,conditional:false}},'A 304 requires a validator')
  reject({...response,sha256:one.sha256},'WordPress empty body digest mismatch')
  reject({...one,sha256:response.sha256},'WordPress empty body digest mismatch')
  for (const bytes of ['1',-1,0.5,Number.MAX_SAFE_INTEGER+1])
    reject({...one,bytes},'Invalid WordPress body size')
  reject({...response,schedule:[{atMs:0,offset:0,size:0}]},'Incorrect WordPress chunk count')
  reject({...response,schedule:[{atMs:0,offset:0,size:0.5},{atMs:2,offset:0.5,size:-0.5}]},
    'Incorrect WordPress chunk count')
})

test('WordPress archive chunks match the gateway at exact and partial block boundaries',()=>{
  const block={atMs:0,offset:0,size:16384},tail={atMs:2,offset:16384,size:1}
  const base={status:200,method:'GET',path:'/',capture:{route:1,shareable:false},bytes:16385,
    sha256:digest(Buffer.alloc(16385)),schedule:[block,tail]}
  const exact={...base,bytes:16384,schedule:[block],sha256:digest(Buffer.alloc(16384))}
  verifyWordpressPackets([base,exact])
  const reject=(schedule,message)=>rejectPackets([{...base,schedule}],message)
  reject([block],'Incorrect WordPress chunk count')
  rejectPackets([{...exact,schedule:[block,{offset:16384,size:0,atMs:2}]}],'Incorrect WordPress chunk count')
  reject([block,tail,{offset:16385,size:0,atMs:4}],'Incorrect WordPress chunk count')
  reject([{...block,size:16383},tail],'Incorrect WordPress chunk size')
  reject([{...block,size:16383},{...tail,offset:16383,size:2}],'Incorrect WordPress chunk size')
  reject([block,{...tail,size:2}],'Incorrect WordPress chunk size')
  reject([block,{...tail,offset:16383}],'Incorrect WordPress chunk offset')
  reject([block,{...tail,atMs:3}],'Incorrect WordPress chunk time')
})

test('WordPress archives preserve a shared content type even when validation finishes first',()=>{
  const capture={route:12,shareable:true}
  const js={method:'GET',path:'/wp-includes/module.js?v',status:200,type:'text/javascript',
    capture,bytes:1,sha256:digest('a'),schedule:[{offset:0,size:1,atMs:0}]}
  const cached={...js,status:304,bytes:0,sha256:digest(''),type:undefined,schedule:[],
    capture:{...capture,conditional:true}}
  const plain={...js,type:'text/plain'}
  const invalid={...cached,type:plain.type}
  const message='Shared WordPress content type changed'
  verifyWordpressPackets([cached,js,{...cached,type:js.type},js])
  verifyWordpressPackets([js,{...plain,capture:{...capture,route:13}}])
  const mutable={...capture,shareable:false}
  verifyWordpressPackets([{...js,capture:mutable},{...plain,capture:mutable}])
  rejectPackets([js,plain],message)
  rejectPackets([js,{...js,type:undefined}],message)
  rejectPackets([{...js,type:undefined},js],message)
  rejectPackets([invalid,js],message)
  rejectPackets([js,invalid],message)
  rejectPackets([invalid,{...cached,type:js.type}],message)
})

test('WordPress route labels preserve shared bodies without merging private requests',()=>{
  const first={status:200,method:'GET',path:'/wp-includes/a.js?v',bytes:1,sha256:digest('a'),
    schedule:[{offset:0,size:1,atMs:0}],capture:{route:4,shareable:true}}
  const other={...first,sha256:digest('b')}
  const privateRow={...first,method:'POST',capture:{route:4,shareable:false}}
  verifyWordpressPackets([first,{...other,capture:{route:5,shareable:true}},first])
  verifyWordpressPackets([privateRow,{...privateRow,sha256:other.sha256}])
  rejectPackets([privateRow,{...privateRow,method:'GET'}],'WordPress capture route changed')
  const reject=(row,message)=>rejectPackets([first,row],message)
  reject(other,'Shared WordPress body changed')
  reject({...first,bytes:2,schedule:[{offset:0,size:2,atMs:0}]},'Shared WordPress body changed')
  reject({...first,path:'/wp-includes/b.js'},'WordPress capture route changed')
  reject({...first,capture:{route:4,shareable:false}},'WordPress capture route changed')
  assert.throws(()=>verifyWordpressPackets([{...first,method:'POST'}]),/Invalid shared WordPress response/)
  assert.throws(()=>verifyWordpressPackets([{...first,status:302}]),/Invalid shared WordPress response/)
})

test('script review rejects shuffled events, changed assets and inverted HTTP barriers',()=>{
  const events=['loading','config','classic:123px:false:classic.js','classic-microtask','error:missing',
    'recovered','write-start','written','write-end','dynamic-inline:sync','after-dynamic-inline',
    'insert:first.js:false','insert:last.js:false','insert:natural.js:true','interactive','natural',
    'A:interactive','A-microtask','inline-module','module:true','external-load','B','resumed','DCL',
    'dynamic-A','dynamic-B','detached:present:false:true','complete','load']
  const finished=['index.html','between.mjs','classic.js','held.css','missing.js','b.js',
    'last.js','a.js','first.js','natural.js']
  const references=['chromium','webkit'].map((engine,i)=>({engine,version:['160.0.8195.19','27.2'][i],
    sha256:'2ed2716ed6579a34cfd9774f6175cda7d96c6207b0204cd352a8846ed5f6a301',
    events:[...events],finished:[...finished]}))
  const valid={domport:[...events],references}
  references[1].events.splice(16,0,...references[1].events.splice(15,1))
  verifyScriptComparison(valid,events)
  for(const corrupt of [
    record=>record.references[0].events.reverse(),
    record=>record.references[0].sha256='0'.repeat(64),
    record=>record.references[1].finished.reverse(),
    record=>record.references[1].finished.push('held.css'),
    ...['inline-module','external-load','detached:present:false:true'].map(name=>record=>{
      record.domport=record.domport.filter(e=>e!==name)
      for(const browser of record.references) browser.events=browser.events.filter(e=>e!==name)
    }),
    record=>record.domport.reverse()
  ]) {
    const changed=structuredClone(valid)
    corrupt(changed)
    assert.throws(()=>verifyScriptComparison(changed,changed.domport))
  }
})


test('each archived summary event must identify the same presented view and document generation',()=>{
  // An isolated event encoder control. No product verdict is created.
  const address={origin:'https://example.test',path:'/'}
  const node={id:19,native:{attached:true}}
  const page={surface:3,generation:4,request:7,realmGeneration:1,nodes:{label:node},address,
    viewCount:4,revision:8,accessibility:[{named:true}],policy:{grants:0,dispatched:0}}
  const frame={page,label:'home',timeNs:'503',scripting:false}
  const data={label:'home',scripting:false,index:0,address,views:4,revision:8,
    sourceGeneration:1,accessibility:1,grants:0,dispatches:0}
  const event={type:'native-frame',sequence:2,monotonicNs:'503',surfaceId:'3',generation:'4',requestId:'7',
    elementId:'19',origin:address.origin,data}
  const trace=[{type:'execution-start'},event,{type:'execution-complete'}]
  verifyFrameLinks([frame],trace)
  for (const alter of [
    record=>{record.generation='5'},
    record=>{record.monotonicNs='504'},
    record=>{record.sequence++},
    record=>{record.requestId='2'},
    record=>{record.elementId='23'},
    record=>{record.data.sourceGeneration++},
    record=>{record.data.dispatches++},
    record=>{record.data.address.path='/other'},
    record=>{record.data.label='step-1'},
    record=>{record.data.accessibility=0}
  ]) {
    const altered=structuredClone(trace)
    alter(altered[1])
    assert.throws(()=>verifyFrameLinks([frame],altered))
  }
  assert.throws(()=>verifyFrameLinks([frame],trace.slice(1)))
})


test('a native activation belongs to exactly one observed count change',()=>{
  const page={generation:4,nodes:{'#take-step':{id:12}}}
  const frames=[1,2,3,4].map((eventCount,index)=>({page,eventCount,timeNs:String(10*(index+1))}))
  const events=[{type:'present',timeNs:'4'},...[12,24,36].map(timeNs=>({
    type:'activate',timeNs:String(timeNs),id:12,generation:4
  }))]
  verifyEventHistory(frames,events,true)
  const reject=edit=>{
    const state=structuredClone({frames,events})
    edit(state)
    assert.throws(()=>verifyEventHistory(state.frames,state.events,true))
  }
  reject(({events})=>events.push({...events.at(-1),timeNs:'41'}))
  reject(({events})=>{events[2].generation++})
  reject(({events})=>{events[2].id++})
  reject(({events})=>{events[2].timeNs='9'})
  reject(({frames})=>{frames[2].eventCount--})
  reject(({frames})=>{frames[0].eventCount++})
  reject(({frames,events})=>{
    events[2].timeNs='14'
    frames[1].eventCount=3
  })
})

function controlFrames(platform,states) {
  const events=[]
  let clock=0
  const frames=states.map(([label,nodes,generation=1],i)=>{
    const push=e=>events.push({...e,generation,timeNs:String(++clock)})
    push({type:'present'})
    const frame={label,eventCount:events.length,timeNs:String(++clock),page:{
      revision:i+1,generation,complete:true,nodes,webViews:0,viewCount:10,viewport:{scale:2.625},
      policy:{realm:'Web',installed:false,grants:0,dispatched:0}
    }}
    const id=states[i][3]
    if(id) push({type:platform==='ios'?'activate':'tap',id})
    return frame
  })
  return {frames,events}
}

function checkChanges(name,source,platform,changes,screen) {
  verifyIndependentCapture(name,source,platform,screen)
  for(const change of changes) {
    const altered=structuredClone(source)
    change(altered)
    assert.throws(()=>verifyIndependentCapture(name,altered,platform,screen),String(change))
  }
}

test('archive checks both native geometry units and one framework action per count after hydration',()=>{
  for(const platform of ['ios','android']) {
    const unit=platform==='ios'?1:2.625
    const nodes=i=>({
      '#root #note':{id:1,native:{attached:true,handle:10,text:'preserved',focused:true}},
      '#action':{id:2,text:'Count '+i,class:i%2?'narrow':'wide',
        native:{attached:true,handle:11,x:0,w:unit*(i%2?176:224)}},
      '#hint':{text:'Step '+i,native:{x:unit*(i%2?136:184),w:40*unit}}
    })
    const data=controlFrames(platform,[['initial',nodes(0)],['input',nodes(0)],
      ['count-0',nodes(0),1,2],['count-1',nodes(1),1,2],['count-2',nodes(2)]])
    data.frames[0].page.complete=data.frames[1].page.complete=false
    data.loads=['index.html','entry.mjs','app.mjs','action.mjs'].map(path=>({method:'GET',path}))
    data.loads.push(...['1','2'].map(body=>({method:'POST',path:'action',body})))
    checkChanges('vue-hydrate',data,platform,[
      c=>{c.frames[2].page.nodes['#root #note'].native.focused=false},
      c=>{c.frames[1].page.nodes['#root #note'].native.text='replacement'},
      c=>{c.frames[0].page.nodes['#action'].native.handle++},
      c=>{c.frames[3].page.nodes['#action'].native.w+=10},
      c=>{c.frames[4].page.nodes['#hint'].native.x+=10},
      c=>{c.events[3].generation++},
      c=>{c.events[3].type=platform==='android'?'activate':'tap'},
      c=>{c.frames[2].eventCount++},
      c=>{c.loads.push(c.loads.at(-1))}
    ])
  }
})

test('archive checks the live valid image alongside decode failures and one native action',()=>{
  const state='checksum=error|good=load|payload=error|checksum:true:0:0|good:true:1:1|payload:true:0:0'
  const nodes=text=>({
    '#continue':{id:8,text,native:{visible:true}},
    '#state':{text:state},
    '#good':{id:5,native:{attached:true,handle:7,visible:true}}
  })
  const data=controlFrames('android',[['image-events',nodes('Continue'),1,8],['sibling',nodes('Done')]])
  data.state=state
  data.requests=['/checksum.png','/good.png','/payload.png']
  checkChanges('images',data,'android',[
    c=>{c.frames[1].page.nodes['#state'].text='good=load'},
    c=>{c.frames[0].page.nodes['#good'].native.visible=false},
    c=>{c.frames[1].page.nodes['#good'].native.handle++},
    c=>{c.requests.pop()},
    c=>{c.events[1].id=5},
    c=>{c.frames[1].page.policy.dispatched++}
  ])
})

// The independent one-color image contains exactly 32 × 32 marker pixels.
test('archive checks link destinations, back navigation and the actual held-stream pixels',()=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGNQKfShKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAOvQhC6d1KYnAAAAAElFTkSuQmCC','base64')
  const url='http://127.0.0.1:24810/'
  const address=(path,fragment='')=>({origin:new URL(url).origin,path,fragment,query:[]})
  const ridge='/paths/ridge.html',home=address('/'),article=address(ridge),detail=address(ridge,'detail')
  const link=link=>({id:3,link,native:{visible:true}})
  const marker=()=>({id:12,text:'Clear skies • 맑음',native:{visible:true,handle:31,attached:true}})
  const data=controlFrames('ios',[
    ['index',{a:link(article),h1:{text:'Hill walks'}},1,3],
    ['details',{a:link(detail),'#detail':{text:'Follow the fence.'}},2,3],
    ['fragment',{},2],['back-fragment',{},2],['back-index',{button:{id:4}},3,4],
    ['saved',{h1:{text:'Saved'}},4],['early',{'#early':marker()},5],
    ['eof',{'#early':marker(),'#tail':{text:'Outlook updated'}},5]
  ])
  for(const [i,at] of [home,article,detail,article,home,address('/saved')].entries())
    data.frames[i].page.address=structuredClone(at)
  data.frames[0].page.traces={scripts:[]}
  data.frames[6].page.complete=false
  data.url=url
  data.pixels=1024
  data.timeline=['chunk','visible','eof'].map((event,i)=>({event,ns:String(i+1)}))
  data.requests=[['POST','/visit']]
  checkChanges('plain',data,'ios',[
    c=>{c.frames[2].page.address.fragment=''},
    c=>{c.frames[3].page.address.fragment='detail'},
    c=>{c.frames[4].page.address.path='/saved'},
    c=>{c.frames[6].page.complete=true},
    c=>{c.frames[7].page.nodes['#early'].native.handle++},
    c=>{c.timeline[1].ns='4'},
    c=>{c.pixels++}
  ],png)
  assert.throws(()=>verifyIndependentCapture('plain',data,'ios',png.subarray(0,38)))
  // The Android callback can name the rendered text child of the link.
  const android=structuredClone(data)
  for(const e of android.events) if(e.type==='activate') e.type='tap'
  for(const [index,kind] of [[0,1],[1,3]]) {
    const {page,eventCount}=android.frames[index]
    page.accessibility=[{clickable:true,named:true,editable:false}]
    const tap=android.events[eventCount]
    tap.id=13
    android.events.splice(eventCount+1,0,{...tap,type:'navigation',kind})
    for(const frame of android.frames.slice(index+1)) frame.eventCount++
  }
  checkChanges('plain',android,'android',[
    c=>{c.events[2].kind=3},
    c=>{c.events[5].kind=1},
    c=>{c.frames[1].page.nodes.a.native.visible=false},
    c=>{c.frames[1].page.accessibility=[]}
  ],png)

})

test('archive checks actual marker pixels in held, completed and blocked order screenshots',()=>{
  // RGB and RGBA 64x64 fills are five and six red levels above the marker.
  const painted=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR42u3PQQkAAAgEsKtjF8vY/2ME38JgBZaafi0CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICApcFU0Jg0zmRqj8AAAAASUVORK5CYII=','base64')
  const blocked=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAZklEQVR42u3QQREAAAQAMHlkUUb/BzmcPVZgkV3zWQgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAECBAgQIECAAAH3LZ9uYcO+iX3BAAAAAElFTkSuQmCC','base64')
  for(const stage of ['pre-eof','complete','css-blocked']) {
    const [bytes,other,pixels]=stage==='css-blocked'?[blocked,painted,0]:[painted,blocked,4096]
    const frame={stage,sha256:digest(bytes),pixels}
    verifyOrderPainting(bytes,frame)
    assert.throws(()=>verifyOrderPainting(bytes,{...frame,pixels:pixels+1}),/Marker count/)
    assert.throws(()=>verifyOrderPainting(other,frame),/Changed presentation/)
    assert.throws(()=>verifyOrderPainting(other,{...frame,sha256:digest(other)}),/Marker count/)
    const truncated=bytes.subarray(0,34)
    assert.throws(()=>verifyOrderPainting(truncated,{...frame,sha256:digest(truncated)}))
  }
})
