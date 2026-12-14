import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { describe, digest } from '../web/visual.mjs'

const source=path=>readFileSync(new URL('../../../'+path,import.meta.url),'utf8')
const box=source('contracts/fixtures/render.js')
const color=source('platforms/ios/RuntimeTests/App/variant.js')
const png=source('tests/layout/assets/layout.html').match(/src="data:image\/png;base64,([A-Za-z0-9+/=]+)"/)[1]
const image=Buffer.from(png,'base64')
const imageHash=digest(image)
export const localKeys=['render','render-color','geometry-read-loop','hangul-paragraph','flex-grid-images','scroll-200ms']
const marker='#card'

function scroller(viewport) {
  const rect=[8,112,viewport.width-16,viewport.height-128]
  assert(rect[2]>0&&rect[3]>180)
  const rows=Array.from({length:26},(_,i)=>({
    rect:[0,i*100,rect[2],100],background:i%2?'#ff9500ff':'#195437ff'
  }))
  return {selector:'#scroll',rect,contentHeight:2600,blockMs:200,rows}
}

export function localInput(key,viewport) {
  assert(localKeys.includes(key))
  assert(Number.isInteger(viewport.width)&&viewport.width>=300)
  assert(Number.isInteger(viewport.height)&&viewport.height>=384)
  const head='<!doctype html><html><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">'+
    '<style>html,body{margin:0;padding:0;background:white}body{font-family:system-ui}'+
    '#card{width:240px;height:48px;background:#0066ff}</style></head><body>'
  let markup='',script
  if(key==='render'||key==='render-color')script=key==='render'?box:color
  else {
    markup='<div id="card"></div>'
    script='const card=document.getElementById("card");\n'
    if(key==='geometry-read-loop') {
      script+='function measure(w){for(let i=0;i<256;i++){'+
        'if(card.offsetWidth!==w||card.getBoundingClientRect().width!==w)throw Error("geometry")}}\nmeasure(240);\n'
    }
    if(key==='hangul-paragraph') {
      markup+='<p id="paragraph" style="margin:16px 8px;font-size:18px;line-height:28px;color:#1e3c30">'+
        '숲길을 따라 천천히 걸었습니다. 맑은 아침 햇살이 나뭇잎 사이로 비쳤습니다. '+
        '언덕 위에 올라 바다를 바라보며 잠시 쉬었습니다.</p>'
    }
    if(key==='flex-grid-images') {
      const pic='<img width="64" height="32" style="display:block;width:64px;height:32px" src="data:image/png;base64,'+png+'">'
      markup+='<div id="row" style="display:flex;gap:12px;margin:16px 8px;background:#e5f4ed">'+pic.repeat(3)+'</div>'+
        '<div id="grid" style="display:grid;grid-template-columns:72px 72px 72px;gap:8px;margin:0 8px;background:#fff1d0">'+
        pic.repeat(6)+'</div>'
    }
    if(key==='scroll-200ms') {
      const {rect,rows}=scroller(viewport)
      markup+='<div id="scroll" style="position:absolute;left:8px;top:112px;width:'+rect[2]+'px;height:'+rect[3]+'px;overflow-y:scroll">'+
        rows.map(row=>'<div style="height:100px;background:'+row.background.slice(0,7)+'"></div>').join('')+'</div>'
      script+='window.domportBenchScroll=null;\n'
    }
    script+='card.addEventListener("click",()=>{card.style.width="190px";card.style.backgroundColor="#ffaa00";'
    if(key==='geometry-read-loop')script+='measure(190);'
    if(key==='scroll-200ms'){
      script+='document.getElementById("scroll").addEventListener("pointerdown",()=>{'+
        // Retain the wall sample that crossed the deadline. A wall-clock
        // correction may arrive before the very next call. Require an
        // advancing monotonic clock to confirm the interval too. Local
        // Domport's frame clock is constant during dispatch, so the OS
        // observer still measures the real turn. Both clocks may stall.
        'const start=performance.now(),wall=Date.now();let end=start,blockedMs=0;'+
        'for(let n=1;n<=33554432;n++){'+
        'blockedMs=Date.now()-wall;if(blockedMs<202&&n%65536)continue;'+
        'end=performance.now();if(blockedMs>=202&&(end===start||end-start>=202))break;'+
        'if(end-start>=1000||blockedMs>=1000||(n>=1048576&&!blockedMs&&end===start))break;}'+
        'window.domportBenchScroll={start,end,blockedMs}},{once:true});'
    }
    script+='});\n'
  }
  return Buffer.from(head+markup+'<script>'+script+'</script></body></html>')
}

async function capture(browser,viewport,key) {
  const bytes=localInput(key,viewport)
  const page=await browser.newPage({viewport:{width:viewport.width,height:viewport.height},
    deviceScaleFactor:viewport.scale,hasTouch:true,isMobile:true})
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  try {
    await page.route('**/*',async route=>{
      errors.push('External request in a local fixture')
      await route.abort()
    })
    await page.setContent(bytes.toString('utf8'),{waitUntil:'load'})
    await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
    const fixed=key==='render'||key==='render-color'
    const selector=fixed?'body > div':marker
    const before=await describe(page,selector,selector)
    assert.deepEqual(before.viewport,viewport)
    const first=key==='render'?300:key==='render-color'?173:240
    assert.deepEqual(before.marker.rect,[0,0,first,48])
    assert.equal(before.marker.background,key==='render'?'#0000ffff':key==='render-color'?'#ff0000ff':'#0066ffff')
    await page.touchscreen.tap(first/2,24)
    const last=key==='render'?200:key==='render-color'?241:190
    await page.waitForFunction(({selector,last})=>document.querySelector(selector).offsetWidth===last,{selector,last},{timeout:5000})
    const after=await describe(page,selector)
    assert.deepEqual(after.viewport,viewport)
    assert.deepEqual(after.marker.rect,[0,0,last,48])
    assert.equal(after.marker.background,fixed?'#0000ffff':'#ffaa00ff')
    for(const frame of [before,after]){
      const images=frame.items.filter(i=>i.kind==='image')
      assert.equal(images.length,key==='flex-grid-images'?9:0)
      for(const item of images){
        assert.equal(item.source,'data:image/png;base64,'+png)
        item.sha256=imageHash
        delete item.source
      }
      if(key==='hangul-paragraph')assert(frame.items.some(i=>i.kind==='text'&&i.text.includes('숲길')))
    }
    let scroll
    if(key==='scroll-200ms') {
      scroll=scroller(viewport)
      const observed=await page.locator('#scroll').evaluate(el=>{
        const r=el.getBoundingClientRect()
        return [r.x,r.y,r.width,r.height,el.scrollHeight]
      })
      assert.deepEqual(observed,[...scroll.rect,scroll.contentHeight])
      await page.touchscreen.tap(scroll.rect[0]+40,scroll.rect[1]+30)
      const blocked=await page.evaluate(()=>window.domportBenchScroll)
      assert(blocked&&blocked.end-blocked.start>=200&&blocked.blockedMs>=200,
        'Reference scroll duration below 200 ms '+JSON.stringify(blocked))
    }
    assert.deepEqual(errors,[])
    return {key,scene:key,source:'local',network:'offline',payloadSHA256:digest(bytes),
      apiDelayMs:0,waitsForAPI:false,view:{viewport,body:before.marker,
        tap:{...before.tap,label:before.tap.text},before,after,fonts:[],
        systemFontDigestsRequired:key==='hangul-paragraph',...(scroll?{scroll}:{})}}
  } finally {await page.close()}
}

export async function prepareLocal(viewport,platform) {
  assert(['ios','android'].includes(platform))
  const selected=platform==='ios'?'webkit':'chromium'
  const result=await withReferenceBrowsers(async(browser,name)=>{
    if(name!==selected)return null
    const scenes={}
    for(const key of localKeys)scenes[key]=await capture(browser,viewport,key)
    return scenes
  })
  return result[selected]
}

export function installLocal(assets,scenes) {
  const path=join(assets,'local')
  mkdirSync(path,{mode:0o700})
  mkdirSync(join(assets,'blobs'),{recursive:true,mode:0o700})
  writeFileSync(join(assets,'blobs',imageHash),image,{mode:0o600,flag:'wx'})
  for(const key of localKeys) {
    const scene=scenes[key]
    const bytes=localInput(key,scene.view.viewport)
    assert.equal(digest(bytes),scene.payloadSHA256)
    writeFileSync(join(path,key+'.html'),bytes,{mode:0o600,flag:'wx'})
  }
  writeFileSync(join(assets,'views.json'),JSON.stringify(scenes),{mode:0o600,flag:'wx'})
}
