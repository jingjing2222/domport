import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { referenceFontFailures, observedFrame, installCalibration, verifyCalibration, verifyCalibratedTrial } from './calibration.mjs'
import { canonical, digest } from './visual.mjs'

// Validator-only fixtures. Neither test creates a timing sample.
test('collector code contains selectors and identities, never response bodies or desktop geometry', () => {
  const assets = mkdtempSync(join(tmpdir(), 'dp-calibration-'))
  const key = 'streaming'
  const origin = 'https://127.0.0.1:24991'
  const entry = '/stream'
  const route = { method: 'GET', route: entry, bytes: 3, sha256: digest('abc') }
  const resources = [{...route,routeSHA256:digest('GET ' + entry)}]
  const payloadSHA256 = digest(canonical(resources))
  const originSHA256 = digest(canonical({ origin,entry }))
  const view = Object.fromEntries(['first','before','after'].map(phase => [phase, {
    marker:{selector:'#'+phase, text:'Text', rect:[533.281,1,1,1]},
    ...(phase === 'before' ? {tap:{selector:'#button'}} : {})
  }]))
  const scenes = { [key]:{ key, scene:key, view, resources, originSHA256, payloadSHA256 } }
  const source = { key:'test-secret', scenes: { [key]:{ key, origin,entry,payloadSHA256,routes:[{
    ...route,headers:[['set-cookie','private-response-value']]
  }] } } }
  try {
    writeFileSync(join(assets,'web.json'),JSON.stringify(source),{ mode:0o600 })
    const altered = structuredClone(scenes)
    altered[key].resources[0].bytes++
    assert.throws(() => installCalibration({assets,scenes:altered}))
    const recipes = installCalibration({assets,scenes})
    const file = join(assets,'calibration.json')
    assert.equal(statSync(file).mode & 0o077,0)
    const bytes = readFileSync(file,'utf8')
    assert.doesNotMatch(bytes,/test-secret|private-response-value|533\.281/)
    const scripts = JSON.parse(bytes)
    assert.deepEqual(Object.keys(scripts[key]),['first','before','after'])
    for (const [phase,script] of Object.entries(scripts[key])) {
      assert.equal(recipes[key][phase],digest(script))
      assert.ok(script.includes('#'+phase))
    }
    assert.throws(() => installCalibration({assets,scenes}),/EEXIST/)
    assert.doesNotMatch(JSON.stringify(recipes),/https|secret|button/)
  } finally { rmSync(assets,{recursive:true,force:true}) }
})

test('a measured trial must reuse the original input, device, fonts and WebView without a collector', () => {
  const sha = 'd'.repeat(40)
  const viewport = {width:411,height:845,scale:2.625}
  const payloadSHA256 = digest('payload')
  const viewSHA256 = digest('device view')
  const key = 'plain-mpa'
  const device = null
  const environment = { model:'Pixel', osBuild:'build', textScale:1, webview:'133.1',
    fonts:[digest('font')], faces:[], scale:viewport.scale, viewport:[411,845] }
  const trial = { key, payloadSHA256 }
  const row = {sha,environment,observed:{bounds:[1080,2400]},payloadSHA256,trial}
  const {scale, ...common} = environment
  const provenance = {sha,device,platform:'android',viewport,entries:{
    [key]:{payloadSHA256, viewSHA256,inputFonts:[],fontFailures:[],environment:{...common,viewport,bounds:row.observed}}
  }}
  assert.equal(verifyCalibratedTrial({row,provenance,device}),viewSHA256)
  const failures = ['WebView text observation differs from the document range',
    'Incomplete WebView glyph raster capture', 'CoreText did not expose an attributable font file',
    'WebKit font capture incomplete', 'WebKit glyph raster could not be bound to one native font file set']
  assert.deepEqual(referenceFontFailures({unavailable:['Incomplete idle child PSS', ...failures]}), failures)
  for (const reasons of [undefined, ...failures.map(f => [f])]) {
    const invalid = structuredClone(provenance)
    invalid.entries[key].fontFailures = reasons
    assert.throws(() => verifyCalibratedTrial({row,provenance:invalid,device}), /Incomplete calibration font evidence/)
  }
  for (const change of [
    copy => { copy.environment.fonts = [] },
    copy => { copy.environment.webview = '133.2' },
    copy => { copy.environment.scale = 3 },
    copy => { copy.environment.textScale = 2 },
    copy => { copy.environment.model = 'Another' },
    copy => { copy.observed.bounds[0]++ },
    copy => { copy.trial.payloadSHA256 = digest('replacement') },
    copy => { copy.calibration = {} },
    copy => { copy.calibrationScripts = {} }
  ]) {
    const copy = structuredClone(row)
    change(copy)
    assert.throws(() => verifyCalibratedTrial({row:copy,provenance,device}))
  }
  assert.throws(() => verifyCalibratedTrial({row,provenance,device:{physical:true}}))
  assert.throws(() => verifyCalibration({sha,stage:'integration',platform:'android',physical:false,
    viewport,device,rows:[],recipes:{},identity:{caSHA256:digest('a'),leafSHA256:digest('b')}}))
})

test('each engine must show every text and image intersecting its own measured viewport', () => {
  const viewport = {width:411,height:845,scale:2.625}
  const style = {color:'#102040ff',background:'#ffffffff'}
  const link = {owner:false,frameDepth:0,kind:'text',language:'en',tag:'a',id:'last',text:'More walks',rect:[8,822,96,18]}
  const marker = {tag:'button',id:'step',text:'Step 1',selector:'#step',rect:[8,8,72,36],...style}
  const label = {owner:true,frameDepth:0,kind:'text',language:'en',tag:'button',id:'step',text:'Step 1',rect:[10,10,60,18]}
  const picture = {owner:false,frameDepth:0,kind:'image',tag:'img',id:'map',sha256:digest('map'),rect:[220,810,240,54]}
  const box = {kind:'box',tag:'button',id:'step',rect:marker.rect,frameDepth:0,owner:true,ownerRoot:true}
  const generated = {kind:'text',language:'en',tag:'li',id:'',rect:[3,45,16,17],owner:false,frameDepth:0,marker:true,text:'1. '}
  const child = {kind:'text',language:'en',tag:'p',id:'',rect:[3,64,56,17],owner:false,frameDepth:1,text:'Clear skies'}
  const draw = item => ({...item,...style})
  const desktop = { viewport, marker, background:'#ffffffff',
    content:[box,label,generated,child,picture,link],items:[box,label,generated,child,picture,link].map(draw) }
  const actual = { ...desktop, documentScale:1, visualViewport:{width:411.04,height:845.3}, fonts:[],
    content:[box,label,generated,child,picture,{...link,rect:[8,855,96,18]}],items:[box,label,generated,child,picture].map(draw) }
  assert.equal(observedFrame(actual,desktop,viewport,[]).items.length,5)
  const faces = ['Trail Sans','Manrope'].map(family => ({
    family, bytes: 2048, sha256: digest(family), format: 'woff2'
  }))
  observedFrame({...actual,fonts:faces.toReversed()},desktop,viewport,faces)
  for (const fonts of [faces.slice(0,1),[...faces,faces[0]],
    [faces[0],{...faces[1],family:faces[0].family}],
    [faces[1],{...faces[0],sha256:faces[1].sha256}]]) {
    assert.throws(() => observedFrame({...actual,fonts},desktop,viewport,faces))
  }
  const wrapped = { ...actual, content:[
    box,{...label,text:'Step ',rect:[10,10,40,18]}, {...label,text:'1',rect:[10,28,10,18]},generated,child,picture,link] }
  wrapped.items = wrapped.content.map(draw)
  assert.equal(observedFrame(wrapped,desktop,viewport,[]).items.length,7)
  const changed = edit => {
    const copy = structuredClone(actual)
    edit(copy)
    assert.throws(() => observedFrame(copy,desktop,viewport,[]))
  }
  changed(copy => { copy.content[1].owner = copy.items[1].owner = false })
  changed(copy => { copy.content[2].owner = copy.items[2].owner = true })
  changed(copy => { copy.content[3].frameDepth = copy.items[3].frameDepth = 0 })
  changed(copy => { copy.items[0].owner = false })
  changed(copy => { copy.items[2].marker = false })
  changed(copy => { copy.items[3].frameDepth = 2 })
  changed(copy => { copy.items[1].language = 'ko' })
  changed(copy => { copy.content[3].language = copy.items[3].language = 'und' })
  changed(copy => { delete copy.content[2].language })
  changed(copy => { copy.content.splice(2,1); copy.items.splice(2,1) })
  changed(copy => { copy.content.splice(3,1); copy.items.splice(3,1) })
  changed(copy => { copy.content.pop() })
  changed(copy => { copy.content.at(-1).text = 'Different destination' })
  changed(copy => { copy.content.at(-1).rect[1] = 844.99 })
  changed(copy => { copy.items.shift() })
  changed(copy => { copy.items.pop() })
  changed(copy => { copy.items.push(draw(copy.content.at(-1))) })
  changed(copy => { copy.content[4].sha256 = copy.items[4].sha256 = digest('different') })
  changed(copy => { copy.items[1].rect = [220,811,240,54] })
  changed(copy => { copy.content.at(-1).rect[1] = Infinity })
  changed(copy => { copy.content.at(-1).url = 'private' })
  changed(copy => { copy.content[1].text = copy.items[1].text = 'Step 2' })
})
