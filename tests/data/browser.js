(async()=>{
  const assert=(ok,name)=>{if(!ok)throw new Error(name)}
  const initial=location.href
  history.replaceState(null,'','/callback?token=secret')
  history.replaceState(null,'','/home#private')
  const home=await (await fetch('/echo')).json()
  assert(home.referer===location.origin+'/home','referrer after replaceState')
  history.pushState(null,'','/store?q=1')
  assert((await (await fetch('/echo')).json()).referer===location.origin+'/store?q=1','referrer after pushState')
  history.replaceState(null,'',initial)
  const stream=await fetch('/late')
  const clone=stream.clone()
  const reader=stream.body.getReader()
  const first=await reader.read()
  assert(!first.done&&new TextDecoder().decode(first.value)==='text-','first chunk')
  assert(stream.bodyUsed&&!clone.bodyUsed,'independent body')
  assert(new TextDecoder().decode((await reader.read()).value)==='후반','last chunk')
  assert((await reader.read()).done,'stream close')
  assert(await clone.text()==='text-후반','tee')
  let used=false
  try{await clone.text()}catch(e){used=e instanceof TypeError}
  assert(used,'body used twice')
  const array=new TextEncoder().encode('한😀')
  const d=new TextDecoder()
  assert(d.decode(array.slice(0,4),{stream:true})+d.decode(array.slice(4))==='한😀','streaming decoder')
  const form=new URLSearchParams({k:'x y'})
  const echo=await fetch('/preserve',{method:'POST',body:form,headers:{'X-WP-Nonce':'nonsecret'}})
  assert(echo.redirected&&echo.status===200,'redirect')
  const body=await echo.json()
  assert(body.body==='k=x+y'&&body.type.startsWith('application/x-www-form-urlencoded'),'body')
  const ctrl=new AbortController()
  const uploadSignal=new AbortController()
  let cancelled
  const upload=new ReadableStream({
    start(c){c.enqueue(Uint8Array.of(1,2))},
    cancel(reason){cancelled=reason;return new Promise(()=>{})}
  })
  const uploading=fetch('/slow-cookie',{method:'POST',body:upload,signal:uploadSignal.signal})
  await Promise.resolve()
  assert(upload.locked,'reading upload')
  const reason=new Error('stop upload')
  uploadSignal.abort(reason)
  await uploading.then(()=>assert(false,'upload continued'),e=>assert(e===reason,'upload reason'))
  assert(cancelled===reason&&!upload.locked,'upload stream cancelled and unlocked')
  const pending=fetch('/slow-cookie',{signal:ctrl.signal})
  ctrl.abort()
  await pending.then(()=>assert(false,'did not abort'),e=>assert(e.name==='AbortError','abort '+e))
  const xhr=new XMLHttpRequest()
  const trace=[]
  xhr.addEventListener('readystatechange',()=>trace.push(xhr.readyState))
  xhr.open('POST','/echo')
  xhr.setRequestHeader('Content-Type','application/x-www-form-urlencoded')
  xhr.responseType='json'
  await new Promise((resolve,reject)=>{
    xhr.onload=resolve
    xhr.onerror=()=>reject(new Error('xhr'))
    xhr.send('k=123')
  })
  assert(xhr.status===200&&xhr.response.body==='k=123','json xhr')
  assert(trace.join().startsWith('1,2,3')&&trace.at(-1)===4,'xhr states '+trace)
  const timeout=new XMLHttpRequest()
  timeout.open('GET','/slow-cookie')
  timeout.timeout=10
  await new Promise((resolve,reject)=>{
    timeout.ontimeout=resolve
    timeout.onload=()=>reject(new Error('timeout'))
    timeout.send()
  })
  assert(timeout.status===0&&timeout.readyState===4,'timeout state')
  const a=await fetch(other+'/cors',{credentials:'include'})
  assert(a.type==='cors'&&a.headers.has('x-visible')&&!a.headers.has('x-hidden'),'CORS exposure')
  const denied=await fetch(other+'/echo',{mode:'no-cors'})
  assert(denied.type==='opaque'&&denied.status===0&&await denied.text()==='','opaque')
  let refused=false
  try{await fetch(other+'/echo')}catch(e){refused=e instanceof TypeError}
  assert(refused,'cors denial')
  assert(!document.cookie.includes('stale'),'retired cookie')
  localStorage.theme='blue'
  assert(localStorage.getItem('theme')==='blue'&&Object.keys(localStorage).includes('theme'),'web storage')
  sessionStorage.setItem('temporary','yes')
  const success=req=>new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)})
  const open=indexedDB.open('library',1)
  open.onupgradeneeded=()=>{
    open.result.createObjectStore('ordered')
    const nested=open.result.createObjectStore('nested',{keyPath:'meta.순번',autoIncrement:true})
    nested.add({name:'generated'})
    nested.put({meta:{순번:9}})
    nested.add({name:'after'})
    const path=['author.id','title']
    const compound=open.result.createObjectStore('compound',{keyPath:path})
    path[0]='changed'
    compound.keyPath[0]='other'
    compound.add({author:{id:12},title:'abc',year:2020})
    open.result.createObjectStore('scalar',{keyPath:''}).add('first')
    const invalid=(name,fn)=>{
      let error
      try{fn()}catch(e){error=e}
      assert(error?.name===name,'invalid key path '+name)
    }
    invalid('DataError',()=>nested.add({meta:null}))
    invalid('DataError',()=>nested.add({meta:{순번:undefined}}))
    invalid('DataError',()=>compound.add({author:{id:12}}))
    invalid('SyntaxError',()=>open.result.createObjectStore('bad',{keyPath:'a..b'}))
    invalid('InvalidAccessError',()=>open.result.createObjectStore('bad',{keyPath:[],autoIncrement:true}))
    const books=open.result.createObjectStore('books',{keyPath:'id'})
    books.put({id:1,title:'original',content:new Uint8Array([2,3,4])})
  }
  const db=await success(open)
  const nestedRows=await success(db.transaction('nested').objectStore('nested').getAll())
  assert(nestedRows.map(row=>row.meta.순번).join(',')==='1,9,10','generated nested key')
  const compoundRow=await success(db.transaction('compound').objectStore('compound').get([12,'abc']))
  assert(compoundRow.year===2020,'compound key')
  assert(await success(db.transaction('scalar').objectStore('scalar').get('first'))==='first','empty path')
  const tx=db.transaction('books','readwrite')
  const edit=tx.objectStore('books').put({id:1,title:'discard'})
  const aborted=new Promise((resolve,reject)=>{tx.onabort=resolve;tx.oncomplete=()=>reject(new Error('committed abort'))})
  await success(edit)
  tx.abort()
  await aborted
  const saved=await success(db.transaction('books').objectStore('books').get(1))
  assert(saved.title==='original'&&saved.content[2]===4,'atomic rollback')
  const write=db.transaction('books','readwrite')
  const record={id:2,title:'final',holes:new Array(3),tail:[1,,],sparse:[,undefined,3,,]}
  record.link=record
  record.signed=new BigInt64Array(new ArrayBuffer(32),8,2)
  record.signed.set([-4n,7n])
  record.unsigned=new BigUint64Array(record.signed.buffer,8,1)
  record.dv=new DataView(record.signed.buffer,3,17)
  record.backing=record.signed.buffer
  record.blob=new Blob([new Uint8Array([0,255,18])],{type:'application/octet-stream'})
  record.extra=new Map([[record.blob,new Set([record.dv,record.unsigned])]])
  record.date=new Date(NaN)
  record.negativeZero=-0
  write.objectStore('books').put(record)
  await new Promise((resolve,reject)=>{write.oncomplete=resolve;write.onabort=reject})
  const value=await success(db.transaction('books').objectStore('books').get(2))
  assert(value.link===value,'structured data')
  assert(value.signed instanceof BigInt64Array&&value.signed[0]===-4n&&value.signed[1]===7n,'signed array')
  assert(value.unsigned instanceof BigUint64Array&&value.unsigned[0]===18446744073709551612n,'unsigned array')
  assert(value.unsigned.buffer===value.backing&&value.signed.buffer===value.backing&&value.dv.buffer===value.backing,'shared buffer')
  assert(value.dv.byteOffset===3&&value.dv.byteLength===17&&value.unsigned.length===1,'view bounds')
  assert(value.extra.get(value.blob).has(value.dv)&&value.extra.get(value.blob).has(value.unsigned),'graph identity')
  assert(value.blob.type==='application/octet-stream'&&new Uint8Array(await value.blob.arrayBuffer()).join(',')==='0,255,18','blob bytes')
  assert(Number.isNaN(+value.date)&&Object.is(value.negativeZero,-0),'invalid date and signed zero')
  assert(value.holes.length===3&&!(0 in value.holes)&&!(2 in value.holes),'array with only holes')
  assert(value.tail.length===2&&value.tail[0]===1&&!(1 in value.tail),'trailing array hole')
  assert(value.sparse.length===4&&!(0 in value.sparse)&&1 in value.sparse&&value.sparse[1]===undefined&&!(3 in value.sparse),'undefined versus hole')
  const sorted=db.transaction('ordered','readwrite')
  const object=sorted.objectStore('ordered')
  const key=['old',new Date(77)],binary=new Uint8Array([3,1])
  object.add('zeta','z')
  object.add('alpha','a')
  object.put('date',new Date(10))
  object.put('array',key)
  object.add('binary',binary)
  const keys=success(object.getAllKeys())
  const count=success(object.count(key))
  const single=success(object.getAll('a'))
  const limit=success(object.getAllKeys(null,2))
  const range=success(object.getAll(IDBKeyRange.bound('a','z',false,true)))
  const binaryKey=success(object.get(binary))
  key[0]='changed';key[1].setTime(99);binary[0]=9
  const original=await keys
  assert(original.length===5&&+original[0]===10&&original[1]==='a'&&original[2]==='z','key order')
  assert(original[4][0]==='old'&&+original[4][1]===77&&await count===1,'snapshotted nested key')
  assert(await binaryKey==='binary'&&new Uint8Array(original[3])[0]===3,'snapshotted binary key')
  assert((await single).join()==='alpha'&&(await range).join()==='alpha'&&(await limit).length===2,'bulk query and limit')
  assert(indexedDB.cmp(['a',2],['a',10])<0&&indexedDB.cmp(new Date(77),new Date(77))===0,'IDB comparison')
  db.close()
  const cache=await caches.open('pages')
  await cache.put('/document',new Response('cached 한글'))
  assert(await (await caches.match('/document#frag')).text()==='cached 한글','cache match')
  const language=lang=>new Request('/vary-key#ignored',{credentials:'include',headers:{'Accept-Language':lang,'X-Source':'test'}})
  for(const lang of ['en','ko'])await cache.put(language(lang),new Response(lang,{headers:{'Vary':'Accept-Language'}}))
  const variants=await cache.keys(language('fr'),{ignoreVary:true})
  assert(variants.length===2&&variants[0].credentials==='include'&&variants[0].headers.get('x-source')==='test','request metadata')
  for(const stored of variants){
    const language=stored.headers.get('accept-language')
    assert((await (await cache.match(stored)).text())===language&&await cache.delete(stored),'match/delete cached variant')
    assert(!await cache.match(stored),'variant eviction')
  }
  assert(!(await cache.keys('/vary-key',{ignoreVary:true})).length,'empty after enumeration')
  await cache.addAll(['/api?id=1','/api?id=2'])
  assert(await (await cache.match('/api?id=1')).text()==='online:1','addAll')
  let rejected=false
  try{await cache.addAll(['/api?id=3','/status'])}catch{rejected=true}
  assert(rejected&&!await cache.match('/api?id=3'),'atomic addAll')
  const sw=navigator.serviceWorker
  let blocked=false
  try {await sw.register(other+'/sw.js')}catch(e){blocked=true}
  assert(blocked,'remote service worker')
  const reg=await sw.register('/sw.js')
  assert(reg.scope===location.origin+'/'&&(await sw.ready).active.scriptURL.endsWith('/sw.js'),'activation')
  assert(await (await fetch('/intercept')).text()==='worker response','respondWith')
  assert(await (await fetch('/proxy')).text()==='online:8','worker fetch')
  assert(await (await fetch('/api?id=9')).text()==='online:9','fallback')
  let rejectedResponse=false
  try{await fetch('/fail')}catch{rejectedResponse=true}
  assert(rejectedResponse,'rejected interception must not fall through')
  let bad=false
  try{await sw.register('/bad-sw.js')}catch(e){bad=true}
  assert(bad&&(await sw.getRegistration()).active.scriptURL.endsWith('/sw.js'),'keep last worker')
  assert(await (await fetch('/match-query')).text()==='online:7','worker URL and ignoreSearch')
  assert(await (await fetch('/background')).text()==='immediate','waitUntil rejection cancelled response')
  assert(await (await fetch('/held')).text()==='not held','waitUntil delayed response')
  for(let n=0;n<100&&!(await caches.match('/background-saved'));n++)await new Promise(r=>setTimeout(r,5))
  assert(await (await caches.match('/background-saved')).text()==='later','worker lifetime retired early')
  return 'ok'
})().then(value=>globalThis.result=value,e=>globalThis.result=String(e)+' '+e.stack)
