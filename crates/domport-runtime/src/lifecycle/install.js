(function pageHooks(port, dom) {
  'use strict'
  const {dispatch, targets, events, id, failure, handler, wrap} = dom
  dom.resourceClock = now => {
    // Task and animation delivery remain driven by the host scheduler.
    dom.eventNow = now
    Object.assign(performance, { timeOrigin: Date.now() - now(), now })
  }
  dom.setupPage = (post, child, parentIsTop, origin, [sheet, allowed,nested,access,closed]) => {
    const scope = globalThis, doc = document
    dom.allowChild=nested
    const compile = Function, defer = queueMicrotask
    dom.compileHandler = (element, name, source) => {
      if (allowed(id(element), name, source)) return compile('event',source)
      defer(() => {
        const event = new Event('securitypolicyviolation',{bubbles:true})
        Object.assign(event,{blockedURI:'inline',effectiveDirective:'script-src-attr',disposition:'enforce'})
        dispatch([doc],event,true)
      })
      return null
    }
    const codec = port.structuredData(port.isProxy,
      value => targets.has(value) || events.has(value) || remotes.has(value),
      () => failure('DataCloneError','This object cannot be cloned'))
    const remotes = new WeakSet(), proxies = new Map()
    const link=dom.linkWindows(access,remote)
    const frameDocument=frame=>frame.isConnected ? link.document(id(frame)) ?? dom.frameDocument(frame) : null
    const send = (key, proxy) => function postMessage(value, target = '/') {
      if (target && typeof target === 'object') target = target.targetOrigin ?? '/'
      target = String(target)
      codec.deliver(value, packet => {
        if (key <= 0 || proxies.get(key) === proxy) post(key, target, packet)
      })
    }
    function remote(key) {
      if (key===0) return scope
      if (!proxies.has(key)) {
        const proxy = new Proxy(Object.create(null), {
          get(target,name,receiver){
            return Reflect.has(target,name) ? Reflect.get(target,name,receiver)
              : proxies.get(key)===receiver ? link.property(key,name) : undefined
          }
        })
        Object.defineProperties(proxy, {
          postMessage: {value:send(key, proxy)}, self:{get:()=>proxy}, window:{get:()=>proxy},
          closed: {get:()=>key < -2 ? closed(key) : key>0 && proxies.get(key)!==proxy}
        })
        if (key>0) {
          // A retained WindowProxy must resolve the active document at access
          // time. A later navigation can revoke access without replacing it.
          const active = () => {
            const current = proxies.get(key)===proxy && frameDocument(wrap(key))
            if (!current) failure('SecurityError','Frame is outside the active origin')
            return current
          }
          Object.defineProperty(proxy,'document',{get:active})
          Object.defineProperty(proxy,'stop',{value(){active(); link.stop(key)}})
          Object.defineProperty(proxy,'customElements',{get:()=>dom.registry(active())})
          for (const name of ['Window','Document','XMLDocument','Node','Element','HTMLElement',
            'DocumentFragment','DOMException','Event','EventTarget','Text','Range','getComputedStyle']) {
            Object.defineProperty(proxy,name,{get(){ active(); return scope[name] }})
          }
        }
        remotes.add(proxy)
        proxies.set(key,Object.freeze(proxy))
      }
      return proxies.get(key)
    }
    const parent = child ? remote(-1) : scope
    Object.defineProperties(scope, {
      parent: {value:parent}, frames:{value:scope}, origin:{value:origin,configurable:true},
      top: {value:parentIsTop ? parent : remote(-2)}, postMessage:{value:send(0),configurable:true,writable:true},
      length:{get:()=>doc.querySelectorAll('iframe').length}
    })
    handler(scope,'message')
    Object.defineProperties(HTMLIFrameElement.prototype, {
      contentWindow:{configurable:true,get(){return this.isConnected ? remote(id(this)) : null}},
      contentDocument:{configurable:true,get(){return frameDocument(this)}}
    })
    dom.indexedFrame = index => doc.querySelectorAll('iframe')[index]?.contentWindow
    const attached = new Map()
    dom.isolateFrame = node => {
      attached.delete(node)
      link.release(node)
      dom.retireFrame(wrap(node))
    }
    dom.attachResponse = (node, generation, url, type, source) => {
      dom.installFrame(wrap(node), url, type, source)
      attached.set(node,generation)
    }
    dom.detachResponse = (node, generation) => {
      if (attached.get(node)!==generation) return
      attached.delete(node)
      dom.retireFrame(wrap(node))
    }
    dom.frameList = handles => {
      const live = new Set(handles)
      for (const key of proxies.keys()) if (key>0 && !live.has(key)) {
        proxies.delete(key)
        link.release(key)
      }
    }
    dom.receiveMessage = (key, origin, packet, retired) => {
      for (const id of retired) proxies.delete(id)
      const event = new MessageEvent('message',{origin,source:remote(key),data:codec.read(packet)})
      dispatch([scope],event,true)
    }
    class PageTransitionEvent extends Event {
      constructor(type, init={}) { super(type,init); this.persisted=!!init.persisted }
      get [Symbol.toStringTag]() { return 'PageTransitionEvent' }
    }
    scope.PageTransitionEvent=PageTransitionEvent
    let hidden=false
    Object.defineProperties(doc, {
      hidden: {get:()=>hidden}, visibilityState:{get:()=>hidden?'hidden':'visible'}
    })
    dom.pageTransition = (type,persisted) => {
      if (type==='pageshow' && hidden) {
        hidden=false
        dispatch([doc],new Event('visibilitychange',{bubbles:true}),true)
      }
      const event = new PageTransitionEvent(type,{persisted,bubbles:true,cancelable:true})
      Object.defineProperty(event,'target',{value:doc})
      dispatch([scope],event,true)
      if (type==='pagehide') {
        hidden=true
        dispatch([doc],new Event('visibilitychange',{bubbles:true}),true)
      }
    }
    let settleFonts, fontReady
    class FontFaceSet extends EventTarget {
      get status(){return settleFonts ? 'loading' : 'loaded'}
      get ready(){return fontReady}
    }
    const fonts = new FontFaceSet()
    fontReady = Promise.resolve(fonts)
    Object.defineProperty(doc, 'fonts', {value:fonts})
    dom.fontLoading = loading => {
      if (loading && !settleFonts) {
        fontReady = new Promise(resolve => {settleFonts = resolve})
        dispatch([fonts],new Event('loading'),true)
      } else if (!loading && settleFonts) {
        const resolve = settleFonts
        settleFonts = undefined
        resolve(fonts)
        dispatch([fonts],new Event('loadingdone'),true)
      }
    }
    dom.windowLoad=()=>{
      const event = new Event('load')
      Object.defineProperty(event,'target',{value:doc})
      dispatch([scope],event,true)
    }
    dom.styleViolation=(attribute,blockedURI)=>{
      const event = new Event('securitypolicyviolation',{bubbles:true})
      Object.assign(event,{blockedURI,effectiveDirective:attribute?'style-src-attr':'style-src-elem',disposition:'enforce'})
      dispatch([doc],event,true)
    }
    const sheets = new WeakMap()
    Object.defineProperty(HTMLLinkElement.prototype,'sheet',{
      configurable:true, get() {
        if (!sheet(id(this))) return null
        if (!sheets.has(this)) {
          const link=this
          sheets.set(this,Object.freeze({ ownerNode:link, get href(){return link.href} }))
        }
        return sheets.get(this)
      }
    })
    let entries=[], limit=250
    const save=performance.getEntriesByType?.bind(performance)
    const getEntriesByType=type=>type==='resource' ? entries.slice() : save?.(type) ?? []
    Object.assign(performance,{
      getEntriesByType, getEntries:()=>entries.slice(),
      getEntriesByName:(name,type)=>entries.filter(e=>e.name===name && (!type||e.entryType===type)),
      clearResourceTimings(){entries=[]},
      setResourceTimingBufferSize(n){limit=Math.min(4096,n>>>0)}
    })
    dom.resourceTime=(name,initiatorType,startTime,responseStart,responseEnd,size,local)=>{
      const details=local!=null
      if (entries.length>=limit) return
      const entry={name,initiatorType,startTime,responseEnd,entryType:'resource',duration:responseEnd-startTime,
        requestStart:details?startTime:0,responseStart:details?responseStart:0,
        transferSize:details&&!local?size:0,decodedBodySize:details?size:0}
      entries.push(Object.freeze(entry))
    }
  }
})
