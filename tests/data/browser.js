(async()=>{
  const assert=(ok,name)=>{if(!ok)throw new Error(name)}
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
    const books=open.result.createObjectStore('books',{keyPath:'id'})
    books.put({id:1,title:'original',content:new Uint8Array([2,3,4])})
  }
  const db=await success(open)
  const tx=db.transaction('books','readwrite')
  const edit=tx.objectStore('books').put({id:1,title:'discard'})
  const aborted=new Promise((resolve,reject)=>{tx.onabort=resolve;tx.oncomplete=()=>reject(new Error('committed abort'))})
  await success(edit)
  tx.abort()
  await aborted
  const saved=await success(db.transaction('books').objectStore('books').get(1))
  assert(saved.title==='original'&&saved.content[2]===4,'atomic rollback')
  const write=db.transaction('books','readwrite')
  const record={id:2,title:'final'}
  record.link=record
  write.objectStore('books').put(record)
  await new Promise((resolve,reject)=>{write.oncomplete=resolve;write.onabort=reject})
  const value=await success(db.transaction('books').objectStore('books').get(2))
  assert(value.link===value,'structured data')
  db.close()
  const cache=await caches.open('pages')
  await cache.put('/document',new Response('cached 한글'))
  assert(await (await caches.match('/document#frag')).text()==='cached 한글','cache match')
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
  return 'ok'
})().then(value=>globalThis.result=value,e=>globalThis.result=String(e)+' '+e.stack)
