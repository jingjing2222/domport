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
  return 'ok'
})().then(value=>globalThis.result=value,e=>globalThis.result=String(e)+' '+e.stack)
