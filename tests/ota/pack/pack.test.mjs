import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rename, link, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { fileURL, publicKeyBytes, verifyPackage } from '../../../packages/ota/index.js'
import { digest, limits, seal, unseal } from '../../../packages/ota/format.js'
import { withBuild } from './fixture.mjs'

test('one byte-identical package and URL mapping on both targets from unmodified build output', ()=>
  withBuild(async ctx=>{
    const first=await ctx.build()
    await rename(join(ctx.dist,'index.html'),join(ctx.directory,'moved'))
    await rename(join(ctx.directory,'moved'),join(ctx.dist,'index.html'))
    const second=await ctx.build()
    assert.deepEqual(first,second)
    assert.equal(publicKeyBytes(ctx.privateKey).length,32)
    assert.deepEqual(publicKeyBytes(ctx.privateKey),publicKeyBytes(ctx.publicKey))
    const {manifest,sha256}=verifyPackage(first.bytes,ctx)
    assert.equal(sha256,digest(first.bytes))
    assert.deepEqual(manifest,first.manifest)
    assert.deepEqual(manifest.targets,['android','ios'])
    assert.deepEqual(manifest.firstScreen,['css/app.css','css/palette.css','first.json','index.html',
      'js/main.js','js/more.js','js/text.js','large.svg','more.json','tile.svg','type.woff2'])
    const {payload}=unseal('DPK1',first.bytes,ctx.publicKey,true)
    let offset=payload
    for (const file of manifest.files) {
      const original=await readFile(join(ctx.dist,file.path))
      assert.deepEqual(original,first.bytes.subarray(offset,offset+file.size))
      assert.equal(digest(original),file.sha256)
      offset+=file.size
    }
    const record = path=>manifest.files.find(f=>f.path===path)
    assert.equal(record('index.html').mime,'text/html; charset=utf-8')
    assert.equal(record('type.woff2').mime,'font/woff2')
    assert.deepEqual(record('index.html').headers,ctx.headers['index.html'])
    assert.deepEqual(record('tile.svg').queries,['','?rev=2'])
    assert.equal(fileURL(manifest,'js/main.js'),'https://catalog.test/app/js/main.js')
    assert.equal(offset,first.bytes.length)
    assert.doesNotMatch(first.bytes.toString('utf8'),/domport\/|navigator.platform|Platform.OS/)
  }))

test('missing HTML, stylesheets, CSS imports, fonts, pictures, modules and public initial data fail closed', ()=>
  withBuild(async ctx=>{
    const first=await ctx.build()
    for (const path of first.manifest.firstScreen) {
      const absolute=join(ctx.dist,path)
      const removed=join(ctx.directory,'missing')
      await rename(absolute,removed)
      await assert.rejects(ctx.build(),/missing required resource/)
      await rename(removed,absolute)
    }
    for (const markup of [
      '<script src="text.js"></script><base href="js/">',
      '<script type="importmap">{"imports":{"./js/text.js":"./missing.js"}}</script><script type="module">import "./js/text.js"</script>',
      '<script>new Worker("./missing-worker.js")</script>',
      '<script type="module">new Worker(new URL("./bad.js",import.meta.url))</script>',
      '<script type="module" src="tile.svg"></script>',
      '<script type=" MoDule " src="missing-file.js"></script>',
      '<link rel="stylesheet" href="first.json">',
      '<style>@import url("tile.svg");</style>',
      '<script src="https://another.test/code.js"></script>', '<img src="/private/user.json">',
      '<img src="../outside.png">', '<img src="tile%2fetc">','<img src="unknown.svg">',
      '<style>article{background:url(no.svg)}</style>', '<script type="module">import "foo"</script>',
      '<img style="background:url(unknown.jpg)">','<script type="module">import("./absent.js")</script>',
    ]) {
      await ctx.put('index.html',markup)
      await assert.rejects(ctx.build(),/missing required|outside approved|ambiguous|unmapped module|MIME mismatch/)
    }
    await ctx.put('index.html','<script type="importmap">{"imports":{"foo":"./js/text.js"}}</script>'+
      '<script type="module">import "foo"</script>')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html','js/text.js'])
    await ctx.put('index.html','<script src="js/text.js"></script><base href="js/"><script src="more.js"></script>')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html','js/more.js','js/text.js','more.json'])
    await ctx.put('index.html','<script type="importmap">{"imports":{"./js/text.js":"./js/more.js"}}</script>'+
      '<script type="module">import "./js/text.js"</script>')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html','js/more.js','more.json'])
    await ctx.put('index.html','<script type="module" src="./js/main.js"></script>')
    await ctx.put('js/main.js','new Worker("./worker.js")')
    await ctx.put('worker.js','importScripts("js/text.js")')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html','js/main.js','js/text.js','worker.js'])
    await ctx.put('index.html','<script>throw Error("signer must never run this")</script>')
    await ctx.build()
  }))

test('reject traversal, header injection, links, incompatible hosts, non-UTF8 text and untrusted mappings', ()=>
  withBuild(async ctx=>{
    for (const update of [
      {app:'other'},{origin:'https://another.test'},{origin:'http://catalog.test'},
      {mount:'/'},{mount:'/app/../'},{mount:'//app/'},{entry:'../index.html'},
      {engine:'0.2.0'},{abi:2},{version:0},{version:1.5},{targets:['android']},
      {firstScreen:['missing.txt']},{allowMethods:['*']},{entry:'%2e%2e/index.html'},
      {schema:{readMin:2,readMax:2,write:1}},
    ]) await assert.rejects(ctx.build({release:{...ctx.release,...update}}))
    for (const pair of [['set-cookie','SID=unexpected'],['content-type','text/javascript'],
      ['location','https://attacker.test'],['content-security-policy','default-src *\r\nX: policy']]) {
      await assert.rejects(ctx.build({headers:{'index.html':[pair]}}),/header/)
    }
    await assert.rejects(ctx.build({headers:{'no.html':[]}}),/unmapped/)
    const outside=join(ctx.directory,'external.txt')
    await writeFile(outside,'private')
    const alias=join(ctx.dist,'alias.txt')
    for (const make of [link,symlink]) {
      await make(outside,alias)
      await assert.rejects(ctx.build(),/non-regular/)
      await unlink(alias)
    }
    await ctx.put('extra.txt',Buffer.from([254,253,255]))
    await assert.rejects(ctx.build(),/UTF-8|utf-8/)
  }))

test('P13 generated optional needs do not add permissions, required methods must ship on both targets', ()=>
  withBuild(async ctx=>{
    const read = name=>readFile(new URL('../../../examples/web/assets/extensions/'+name,import.meta.url))
    const file='domport.requires.json'
    const requirements=JSON.parse(await read(file))
    await ctx.put(file,await read(file))
    await ctx.put('js/main.js',await read('app.js'))
    const empty={...ctx.host, targets:{ios:{format:1,contracts:[]},android:{format:1,contracts:[]}}}
    const optional=await ctx.build({host:empty})
    assert.deepEqual(verifyPackage(optional.bytes,{...ctx,host:empty}).manifest.requires,requirements)
    const haptic=requirements.features.find(f=>f.id==='domport.haptics')
    haptic.required=true
    await ctx.put(file,JSON.stringify(requirements))
    const required=await ctx.build()
    await assert.rejects(ctx.build({host:empty}),/missing required/)
    const androidOnly={...ctx.host,targets:{...ctx.host.targets,ios:empty.targets.ios}}
    assert.throws(()=>verifyPackage(required.bytes,{...ctx,host:androidOnly}),/on ios/)
    await assert.rejects(ctx.build({release:{...ctx.release,requires:{format:1,features:[]}}}),/mismatch/)
    for (const change of [{minMinor:999},{major:9},{methods:[2]},{methods:[1,1]}, {required:'false'},
      {grant:true},{id:'unregistered'}]) {
      await ctx.put(file,JSON.stringify({format:1,features:[{...haptic,...change}]}))
      await assert.rejects(ctx.build())
    }
    await ctx.put(file,JSON.stringify({format:1,features:requirements.features.map(f=>({...f,required:true}))}))
    await assert.rejects(ctx.build(),/missing required/)
  }))

test('untrusted signature, path aliasing, omitted dependencies and malformed or modified bytes are rejected', ()=>
  withBuild(async ctx=>{
    const {bytes}=await ctx.build()
    const {payload,value}=unseal('DPK1',bytes,ctx.publicKey,true)
    for (const at of [0,5,8,payload-1,payload,bytes.length-1]) {
      const bad=Buffer.from(bytes)
      bad[at]^=1
      assert.throws(()=>verifyPackage(bad,ctx))
    }
    assert.throws(()=>verifyPackage(bytes,{...ctx,publicKey:generateKeyPairSync('ed25519').publicKey}),/signature/)
    assert.throws(()=>verifyPackage(bytes.subarray(0,-1),ctx),/truncated/)
    assert.throws(()=>verifyPackage(Buffer.concat([bytes,Buffer.from([0])]),ctx),/trailing/)
    for (const adjust of [
      m=>m.files.reverse(), m=>m.files[0].path='../escape.css', m=>m.files[0].path='css/%252e.css',
      m=>m.files[0].path=m.files[1].path, m=>m.files[0].mime='text/javascript',
      m=>m.files[0].size++, m=>m.files[0].queries.push('?user=123'),m=>m.firstScreen.splice(0,1),
      m=>m.requires.grant='root',m=>m.app='different',m=>m.targets=['ios'],m=>m.origin='https://other.test',
    ]) {
      const changed=structuredClone(value)
      adjust(changed)
      const forged=Buffer.concat([seal('DPK1',changed,ctx.privateKey),bytes.subarray(payload)])
      assert.throws(()=>verifyPackage(forged,ctx))
    }
  }))

test('JSON modules and web manifests keep their destination even when the same URL is also data', ()=>
  withBuild(async ctx=>{
    await ctx.put('index.html','<link rel="preload" as="fetch" href="manifest.json">'+
      '<link rel="manifest" href="manifest.json"><script type="module" src="json.js"></script>')
    await ctx.put('json.js','import preview from "./first.json" with { "type": "json" };'+
      'import("./more.json", { with: { type: "json" } });')
    await ctx.put('manifest.json',JSON.stringify({icons:[{src:'icon.svg?size=22'}],
      shortcuts:[{icons:[{src:'large.svg'}]}]}))
    await assert.rejects(ctx.build(),/missing required resource icon.svg/)
    await ctx.put('icon.svg','<svg xmlns="http://www.w3.org/2000/svg"/>')
    const pkg=await ctx.build()
    const {manifest}=verifyPackage(pkg.bytes,ctx)
    assert.deepEqual(manifest.firstScreen,['first.json','icon.svg','index.html','json.js','large.svg',
      'manifest.json','more.json'])
    assert.deepEqual(manifest.files.find(f=>f.path==='icon.svg').queries,['','?size=22'])
    await ctx.put('json.js','import("./tile.svg", {"with": {"type": "json"}})')
    await assert.rejects(ctx.build(),/MIME mismatch for json/)
  }))

test('deferred workers use the final document base without rebasing the script or its imports', ()=>
  withBuild(async ctx=>{
    await ctx.put('index.html','<script src="blocking.js"></script>'+
      '<script type="module" src="js/main.js?entry=1"></script>'+
      '<script defer src="deferred.js"></script>'+
      '<script type="module">new Worker("inline-worker.js")</script>'+
      '<base href="sub/"><base href="ignored/">')
    await ctx.put('blocking.js','new Worker("blocking-worker.js")')
    await ctx.put('js/main.js','import "./child.js";new Worker("worker.js?v=2");'+
      'new Worker(new URL("./relative.js",import.meta.url))')
    await ctx.put('js/child.js','new Worker("transitive.js")')
    await ctx.put('deferred.js','new SharedWorker("shared.js")')
    for (const name of ['blocking-worker.js','js/relative.js','sub/shared.js',
      'sub/transitive.js','sub/inline-worker.js','sub/worker.js']) await ctx.put(name,'self.close()')
    const first=await ctx.build()
    const {manifest}=verifyPackage(first.bytes,ctx)
    assert.deepEqual(manifest.firstScreen,['blocking-worker.js','blocking.js','deferred.js','index.html',
      'js/child.js','js/main.js','js/relative.js','sub/inline-worker.js','sub/shared.js',
      'sub/transitive.js','sub/worker.js'])
    assert.deepEqual(manifest.files.find(f=>f.path==='js/main.js').queries,['','?entry=1'])
    assert.deepEqual(manifest.files.find(f=>f.path==='sub/worker.js').queries,['','?v=2'])
    await ctx.put('worker.js','importScripts("wrong-base.js")')
    await ctx.put('sub/worker.js','importScripts("local.js")')
    await assert.rejects(ctx.build(),/missing required resource sub\/local.js/)
    await ctx.put('sub/local.js','self.close()')
    const {bytes}=await ctx.build()
    const {value,payload}=unseal('DPK1',bytes,ctx.publicKey,true)
    value.firstScreen=value.firstScreen.filter(key=>key!=='sub/worker.js')
    assert.throws(()=>verifyPackage(Buffer.concat([seal('DPK1',value,ctx.privateKey),bytes.subarray(payload)]),ctx),
      /omitted first-screen dependency/)
  }))

const inlineFrame = html=>'<iframe src="unused.html" srcdoc="'+
  html.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')+
  '"></iframe>'

test('nested srcdoc inherits a base, isolates import maps and checks its query mappings on verification', ()=>
  withBuild(async ctx=>{
    const sibling=path=>inlineFrame('<script type="importmap">{"imports":{"local":"./'+path+'"}}</script>'+
      '<script type="module" src="shared.js"></script>')
    await ctx.put('index.html','<base href="sub/">'+inlineFrame('')+
      inlineFrame('<base href="child/">'+inlineFrame('<img src="inside.svg?rev=2&amp;d=3">'))+
      sibling('one.js')+sibling('two.js')+'<img src="outside.svg">')
    await ctx.put('sub/shared.js','import "local"')
    await ctx.put('sub/one.js','export default 1')
    await ctx.put('sub/two.js','export default 2')
    await ctx.put('sub/outside.svg','<svg></svg>')
    await assert.rejects(ctx.build(),/missing required resource sub\/child\/inside.svg/)
    await ctx.put('sub/child/inside.svg','<svg></svg>')
    const {bytes}=await ctx.build()
    const {manifest}=verifyPackage(bytes,ctx)
    assert.deepEqual(manifest.firstScreen,['index.html','sub/child/inside.svg','sub/one.js',
      'sub/outside.svg','sub/shared.js','sub/two.js'])
    const image=manifest.files.find(f=>f.path==='sub/child/inside.svg')
    assert.deepEqual(image.queries,['','?rev=2&d=3'])
    const {value,payload}=unseal('DPK1',bytes,ctx.publicKey,true)
    value.files.find(f=>f.path===image.path).queries=['']
    assert.throws(()=>verifyPackage(Buffer.concat([seal('DPK1',value,ctx.privateKey),bytes.subarray(payload)]),ctx),
      /unsigned dependency query/)
  }))

test('a present srcdoc suppresses src even when empty and cannot hide missing or disallowed resources', ()=>
  withBuild(async ctx=>{
    await ctx.put('index.html','<iframe srcdoc="&lt;img src=\'missing.svg?rev=2\'&gt;"></iframe>')
    await assert.rejects(ctx.build(),/missing required resource missing.svg/)
    await ctx.put('index.html',inlineFrame(''))
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html'])
    await ctx.put('index.html','<iframe src="unused.html"></iframe>')
    await assert.rejects(ctx.build(),/missing required resource unused.html/)
    await ctx.put('index.html',inlineFrame(inlineFrame('<img src="https://other.example/escape.svg">')))
    await assert.rejects(ctx.build(),/outside approved mount/)
    await ctx.put('index.html',inlineFrame('<script src="tile.svg"></script>'))
    await assert.rejects(ctx.build(),/MIME mismatch/)
  }))

test('a module preceding base locates a worker available only under the final base', ()=>
  withBuild(async ctx=>{
    await ctx.put('index.html','<script type="module" src="js/main.js"></script><base href="sub/">')
    await ctx.put('js/main.js','new Worker("worker.js")')
    await ctx.put('sub/worker.js','self.close()')
    const expected=['index.html','js/main.js','sub/worker.js']
    assert.deepEqual((await ctx.build()).manifest.firstScreen,expected)
  }))

// Both candidates exist. A missing-file error cannot stand in for an
// assertion about which of the two URLs a deferred module actually uses.
test('when both workers exist only the final base supplies the deferred worker', ()=>
  withBuild(async ctx=>{
    await ctx.put('index.html','<script type="module" src="js/main.js"></script><base href="sub/">')
    await ctx.put('js/main.js','new Worker("worker.js")')
    await ctx.put('sub/worker.js','self.close()')
    await ctx.put('worker.js','self.postMessage("root")')
    const expected=['index.html','js/main.js','sub/worker.js']
    assert.deepEqual((await ctx.build()).manifest.firstScreen,expected)
    await ctx.put('index.html','<link rel="modulepreload" href="js/main.js">'+
      '<script type="module" src="js/main.js"></script><base href="sub/">')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,expected)
    await ctx.put('index.html','<script defer>new Worker("worker.js")</script><base href="sub/">')
    assert.deepEqual((await ctx.build()).manifest.firstScreen,['index.html','worker.js'])
  }))

test('inline frames share the package context budget and reset the worker base for each child', ()=>
  withBuild(async ctx=>{
    const frame=base=>inlineFrame('<script type="module" src="child.js"></script><base href="'+base+'/">')
    await ctx.put('index.html','<base href="sub/">'+frame('one')+frame('two'))
    await ctx.put('sub/child.js','new Worker("worker.js")')
    await ctx.put('sub/one/worker.js','self.close()')
    await assert.rejects(ctx.build(),/missing required resource sub\/two\/worker.js/)
    await ctx.put('sub/two/worker.js','self.close()')
    const {bytes}=await ctx.build()
    assert.deepEqual(verifyPackage(bytes,ctx).manifest.firstScreen,
      ['index.html','sub/child.js','sub/one/worker.js','sub/two/worker.js'])
    await ctx.put('index.html','<iframe srcdoc></iframe>'.repeat(limits.files*4))
    await assert.rejects(ctx.build(),/excessive document contexts/)
  }))
