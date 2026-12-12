(function installNetwork(invoke, origin, dom, activation) {
  'use strict'
  const parse = JSON.parse, stringify = JSON.stringify, define = Object.defineProperty
  const requests = new Map()
  function call(op, data={}) {
    const [ok, result] = parse(invoke(op, stringify(data)))
    if (ok) return result
    if (result === 'TypeError') throw new TypeError('Invalid request')
    throw new DOMException('Operation failed',result)
  }
  const formEncode = s => encodeURIComponent(s).replace(/%20/g,'+').replace(/[!'()~]/g,
    c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())
  function decode(s) {
    s=s.replace(/\+/g,' ')
    try {return decodeURIComponent(s)}catch {return s}
  }
  function entries(init) {
    if (typeof init === 'string') return init.replace(/^\?/,'').split('&').filter(Boolean).map(s=>{
      const i=s.indexOf('=')
      return i<0 ? [decode(s),''] : [decode(s.slice(0,i)),decode(s.slice(i+1))]
    })
    if (init != null && typeof init[Symbol.iterator] === 'function') return Array.from(init, v=>{
      const pair=Array.from(v,String)
      if(pair.length!==2)throw new TypeError('Expected name and value')
      return pair
    })
    return Object.entries(init??{}).map(([k,v])=>[k,String(v)])
  }
  const search = new WeakMap()
  class URLSearchParams {
    constructor(init='') { search.set(this,{items:entries(init)}) }
    get size(){return search.get(this).items.length}
    append(k,v){search.get(this).items.push([String(k),String(v)]); update(this)}
    delete(k,v){const list=search.get(this);list.items=list.items.filter(([name,value])=>name!==String(k)||(v!==undefined&&value!==String(v)));update(this)}
    get(k){return search.get(this).items.find(p=>p[0]===String(k))?.[1]??null}
    getAll(k){return search.get(this).items.filter(p=>p[0]===String(k)).map(p=>p[1])}
    has(k,v){return search.get(this).items.some(p=>p[0]===String(k)&&(v===undefined||p[1]===String(v)))}
    set(k,v){
      k=String(k);v=String(v)
      const list=search.get(this)
      let seen=false
      list.items=list.items.filter(p=>{if(p[0]!==k)return true;if(seen)return false;seen=true;p[1]=v;return true})
      if(!seen)list.items.push([k,v])
      update(this)
    }
    sort(){search.get(this).items.sort(([a],[b])=>a<b?-1:a>b?1:0);update(this)}
    *entries(){for(const p of search.get(this).items)yield p.slice()}
    *keys(){for(const [k] of this)yield k}
    *values(){for(const [,v] of this)yield v}
    forEach(fn,receiver){for(const [k,v] of this)fn.call(receiver,v,k,this)}
    [Symbol.iterator](){return this.entries()}
    toString(){return search.get(this).items.map(p=>p.map(formEncode).join('=')).join('&')}
  }
  function update(params){const list=search.get(params);if(list.owner)list.owner.search=params.toString()}
  const records=new WeakMap()
  function parts(url,base,key,value){
    try {return call('url',{url:String(url),base:base===undefined?undefined:String(base),key,value})}
    catch{throw new TypeError('Invalid URL')}
  }
  class URL {
    constructor(url,base) {
      if(!arguments.length)throw new TypeError('Expected a URL')
      const data=parts(url,base)
      const params=new URLSearchParams(data.search)
      search.get(params).owner=this
      records.set(this,{data,params})
    }
    static canParse(...args){return this.parse(...args)!==null}
    static parse(...args){try{return new URL(...args)}catch{return null}}
    get searchParams(){return records.get(this).params}
    toString(){return this.href}
    toJSON(){return this.href}
  }
  const fields=['href','protocol','host','hostname','port','pathname','search','hash','origin','username','password']
  for(const key of fields)define(URL.prototype,key,{
    configurable:true,enumerable:true,get(){return records.get(this).data[key]},
    set:key==='origin'?undefined:function(v){
      const u=records.get(this)
      if(key==='href')u.data=parts(v)
      else try {u.data=parts(u.data.href,undefined,key,String(v))}catch{return}
      if(key==='search'||key==='href')search.get(u.params).items=entries(u.data.search)
    }
  })
  const active=()=>call('history')
  const current=()=>active().href
  function base(){
    const raw=document.querySelector?.('base[href]')?.getAttribute('href')
    const href=current()
    if (raw!=null) try {const url=new URL(raw,href).href;return call('base',{url})}catch{}
    return href
  }
  const absolute=path=>new URL(path,base()).href
  const state=h=>h.state==null?null:parse(h.state)
  function announce(oldURL,next,pop){
    if(!next)return
    const newURL=next.href
    const changed=new URL(oldURL).hash!==new URL(newURL).hash
    setTimeout(()=>{
      if(pop)dispatchEvent(Object.assign(new Event('popstate'),{state:state(next)}))
      if(changed)dispatchEvent(Object.assign(new Event('hashchange'),{oldURL,newURL}))
    },0)
  }
  function navigate(url,replace=false){
    const oldURL=current()
    const next=call('navigate',{url:absolute(url),replace})
    announce(oldURL,next,false)
  }
  class Location {
    assign(url){navigate(url)}
    replace(url){navigate(url,true)}
    reload(){call('go',{delta:0})}
    toString(){return current()}
  }
  const location=new Location()
  for(const key of fields.slice(0,9))define(location,key,{
    enumerable:true,get:()=>parts(current())[key],
    set:key==='origin'?undefined:v=>{if(key==='href')navigate(v);else{const url=new URL(current());url[key]=v;navigate(url.href)}}
  })
  function change(value,url,replace){
    let encoded
    try{encoded=stringify(value,(_,v)=>{if(typeof v==='function'||typeof v==='symbol')throw new Error();return v})}
    catch{throw new DOMException('Unserializable state','DataCloneError')}
    call('state',{url:url==null||url===''?current():absolute(url),replace,state:encoded})
  }
  class History {
    get length(){return active().length}
    get state(){return state(active())}
    pushState(value,title,url){change(value,url,false)}
    replaceState(value,title,url){change(value,url,true)}
    go(n=0){announce(current(),call('go',{delta:Number(n)|0}),true)}
    back(){this.go(-1)}
    forward(){this.go(1)}
  }
  class Navigator {
    get userAgent(){return 'Domport/1.0'}
    get appVersion(){return '1.0 (Domport)'}
    get appName(){return 'Netscape'}
    get appCodeName(){return 'Mozilla'}
    get vendor(){return ''}
    get product(){return 'Gecko'}
    get language(){return 'en-US'}
    get languages(){return Object.freeze(['en-US','en'])}
    get cookieEnabled(){return origin!=='null'}
    get onLine(){return call('online')}
    get maxTouchPoints(){return 5}
    get platform(){return ''}
    sendBeacon(url,data=''){return call('beacon',{url:absolute(url),body:String(data??'')})}
  }
  Object.assign(globalThis,{URL,URLSearchParams,Location,History,Navigator})
  for(const [name,value] of Object.entries({origin,history:new History(),navigator:new Navigator()}))
    define(globalThis,name,{value,configurable:true,enumerable:true})
  for(const obj of [globalThis,document])define(obj,'location',{enumerable:true,get:()=>location,set:v=>navigate(v)})
  Object.defineProperties(document,{
    URL:{get:current,configurable:true},documentURI:{get:current,configurable:true},
    baseURI:{get:base,configurable:true},domain:{get:()=>location.hostname,configurable:true},
    referrer:{get:()=>'',configurable:true},
    cookie:{get:()=>call('cookie'),set:value=>call('setCookie',{value:String(value)}),configurable:true}
  })
  const codecs=installFetch({call, requests, absolute, parse, stringify})
  installStorage({call,absolute,parse,stringify,...codecs})
  class ServiceWorkerRegistration {
    constructor(data){
      this.scope=data.scope
      this.active=Object.freeze({scriptURL:data.scriptURL,state:'activated'})
      this.installing=this.waiting=null
    }
    async unregister(){return call('unregister',{scope:this.scope})}
  }
  const waiters=[]
  class ServiceWorkerContainer extends EventTarget{
    async register(script,options={}){
      if(options.type&&options.type!=='classic')throw new TypeError('Expected classic worker')
      const url=absolute(script),scope=options.scope==null?new URL('./',url).href:absolute(options.scope)
      const id=call('register',{url,scope})
      return new Promise((resolve,reject)=>requests.set(id,(kind,value)=>{
        requests.delete(id)
        if(kind!=='registered'){reject(new TypeError('Service worker registration failed'));return}
        const data=parse(value),registration=new ServiceWorkerRegistration(data)
        resolve(registration)
        if(this.controller){
          for(const done of waiters.splice(0))done(registration)
          this.dispatchEvent(new Event('controllerchange'))
        }
      }))
    }
    async getRegistration(url=current()){
      const value=call('registration',{url:absolute(url)})
      return value?new ServiceWorkerRegistration(value):undefined
    }
    get controller(){
      const data=call('registration',{url:current()})
      return data?new ServiceWorkerRegistration(data).active:null
    }
    get ready(){
      const data=call('registration',{url:current()})
      return data?Promise.resolve(new ServiceWorkerRegistration(data)):new Promise(resolve=>waiters.push(resolve))
    }
  }
  if(origin!=='null'&&(location.protocol==='https:'||['127.0.0.1','[::1]','localhost'].includes(location.hostname))){
    Object.assign(globalThis,{ServiceWorkerRegistration,ServiceWorkerContainer})
    Object.defineProperty(navigator,'serviceWorker',{value:new ServiceWorkerContainer()})
  }
  activation(dom,{call,current,absolute,navigate})
  dom.locationChange=(oldURL,newURL,pop)=>announce(oldURL,{...active(),href:newURL},pop)
  return function deliver(id,kind,value){
    const receiver=requests.get(id)
    if(!receiver)return
    if(kind==='end'||kind==='error')requests.delete(id)
    receiver(kind,kind==='head'?parse(value):value)
  }
})
