(function serviceWorker(invoke,send,scriptURL,scope,now,lifetime){
  'use strict'
  const {parse,stringify}=JSON
  const call=(op,data={})=>{
    const [ok,value]=parse(invoke(op,stringify(data)))
    if(!ok)throw new TypeError('Operation denied')
    return value
  }
  class Event{
    constructor(type,options={}){
      this.type=String(type);this.cancelable=!!options.cancelable
      this.defaultPrevented=false;this.target=null;this.currentTarget=null
    }
    preventDefault(){if(this.cancelable)this.defaultPrevented=true}
  }
  class EventTarget{
    constructor(){this.handlers=new Map()}
    addEventListener(type,fn){const h=this.handlers.get(type)??new Set();h.add(fn);this.handlers.set(type,h)}
    removeEventListener(type,fn){this.handlers.get(type)?.delete(fn)}
    dispatchEvent(event){
      const receiver=this===route?globalThis:this
      event.target=receiver;event.currentTarget=receiver
      try{
        for(const fn of [...this.handlers.get(event.type)??[]]){
          if(typeof fn==='function')fn.call(receiver,event)
          else fn?.handleEvent?.(event)
        }
      }finally{event.currentTarget=null}
      return !event.defaultPrevented
    }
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
  // One due timer per native turn, followed by a microtask checkpoint.
  // Jobs and timers share one lifetime. No timer survives event retirement.
  const timers=new Map()
  let nextTimer=1
  function setTimeout(fn,delay=0,...args){
    if(typeof fn!=='function')throw new TypeError('Expected a callback')
    const id=nextTimer++
    timers.set(id,{at:now()+Math.max(0,Number(delay)|0),fn,args})
    return id
  }
  function clearTimeout(id){timers.delete(Number(id))}
  function runDueTimer(){
    const limit=now()
    let due,first
    for(const [id,timer] of timers){
      if(timer.at<=limit&&(!first||timer.at<first.at)){due=id;first=timer}
    }
    if(first){timers.delete(due);first.fn.apply(globalThis,first.args)}
  }
  const absolute=url=>new URL(url).href
  const url=Object.freeze(new URL(scriptURL))
  Object.assign(globalThis,{self:globalThis,location:url,origin:url.origin,registration:Object.freeze({scope}),
    Event,EventTarget,DOMException,AbortSignal,AbortController,URL,setTimeout,clearTimeout,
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
    if(!request){await Promise.all(pending);return}
    // Fetch delivery is independent of waitUntil, including rejections.
    // Keep this realm scheduled while its remaining lifetime work settles.
    if(pending.length){
      lifetime(true)
      Promise.allSettled(pending).then(()=>lifetime(false))
    }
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
      if(id===0)return runDueTimer()
      const fn=requests.get(id)
      if(fn)fn(kind,kind==='head'?parse(value):value)
    }
  }
})
