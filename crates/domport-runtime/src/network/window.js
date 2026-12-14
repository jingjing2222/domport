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
  const {URL,URLSearchParams,fields,parts}=installURL(call)
  const active=()=>call('history')
  const current=()=>active().href
  function base(){
    const raw=document.querySelector?.('base[href]')?.getAttribute('href')
    const state=active(), href=state.inheritedBase??state.href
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
  installStorage({call,absolute,parse,stringify,...codecs,report:dom.report,
    listenerThrew:event=>dom.events.get(event)?.listenerThrew})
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
