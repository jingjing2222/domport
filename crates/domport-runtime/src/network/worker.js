(function serviceWorker(invoke,send,scriptURL,scope){
  'use strict'
  const {parse,stringify}=JSON
  const call=(op,data={})=>{
    const [ok,value]=parse(invoke(op,stringify(data)))
    if(!ok)throw new TypeError('Operation denied')
    return value
  }
  class Event{constructor(type){this.type=type}}
  class EventTarget{
    constructor(){this.handlers=new Map()}
    addEventListener(type,fn){const h=this.handlers.get(type)??new Set();h.add(fn);this.handlers.set(type,h)}
    removeEventListener(type,fn){this.handlers.get(type)?.delete(fn)}
    dispatchEvent(event){for(const fn of this.handlers.get(event.type)??[])fn.call(globalThis,event)}
  }
  class DOMException extends Error{constructor(message,name){super(message);this.name=name}}
  class AbortSignal extends EventTarget{
    aborted=false
    throwIfAborted(){if(this.aborted)throw this.reason}
  }
  class AbortController{
    signal=new AbortSignal()
    abort(reason=new DOMException('Aborted','AbortError')){
      if(this.signal.aborted)return
      this.signal.aborted=true;this.signal.reason=reason;this.signal.dispatchEvent(new Event('abort'))
    }
  }
  class URL{
    constructor(url,base=scriptURL){Object.assign(this,call('url',{url:String(url),base:String(base)}))}
    toString(){return this.href}
  }
  const route=new EventTarget(),requests=new Map()
  const absolute=url=>new URL(url).href
  const url=Object.freeze(new URL(scriptURL))
  Object.assign(globalThis,{self:globalThis,location:url,origin:url.origin,registration:Object.freeze({scope}),
    Event,EventTarget,DOMException,AbortSignal,AbortController,URL,
    addEventListener:route.addEventListener.bind(route),removeEventListener:route.removeEventListener.bind(route),
    skipWaiting:async()=>{},clients:Object.freeze({claim:async()=>{}})})
  // Worker URLs use the same form-encoded query rules as the document.
  class URLSearchParams{
    constructor(input){this.values=Array.from(typeof input==='string'?input.replace(/^\?/,'').split('&').filter(Boolean).map(s=>s.split('=')):Object.entries(input??{}))}
    append(k,v){this.values.push([k,v])}
    toString(){return this.values.map(p=>p.map(v=>encodeURIComponent(v).replace(/%20/g,'+')).join('=')).join('&')}
  }
  globalThis.URLSearchParams=URLSearchParams
  const codecs=installFetch({call,requests,absolute,parse,stringify})
  installStorage({call,absolute,parse,stringify,...codecs,worker:true})
  const finish=out=>send(stringify(out))
  async function fire(type,request){
    const pending=[]
    let response,open=true
    const event=Object.assign(new Event(type),{
      waitUntil(value){if(!open)throw new DOMException('Late lifetime promise','InvalidStateError');pending.push(Promise.resolve(value))}
    })
    if(request)Object.assign(event,{request,respondWith(value){
      if(!open||response)throw new DOMException('Late response','InvalidStateError')
      response=Promise.resolve(value)
    }})
    route.dispatchEvent(event)
    globalThis['on'+type]?.(event)
    open=false
    await Promise.all(pending)
    if(!request)return
    if(!response){finish({type:'fallback'});return}
    const result=await response
    if(!(result instanceof Response))throw new TypeError('Expected Response')
    finish({type:'response',status:result.status,headers:[...result.headers],bytes:codecs.encoded(await result.bytes())})
  }
  return raw=>{
    const operation=raw==null
      ? fire('install').then(()=>fire('activate')).then(()=>finish({type:'installed'}))
      : (async()=>{
          const data=parse(raw)
          const request=new Request(data.url,{headers:data.headers,credentials:data.credentials})
          request.destination=data.destination;request.mode=data.mode
          await fire('fetch',request)
        })()
    operation.catch(()=>finish({type:'failed'}))
    return function deliver(id,kind,value){
      const fn=requests.get(id)
      if(fn)fn(kind,kind==='head'?parse(value):value)
    }
  }
})
