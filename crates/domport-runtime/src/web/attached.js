(function installAttachedHTML(port,dom){
  'use strict'
  if (!port.htmlStream) return
  const {id,wrap,report,failure} = dom
  const execute=Function, registries=new WeakMap()
  // A registry belongs to the child browsing context. Parsing a standalone
  // DOMParser document never consults the embedding page's registry.
  class CustomElementRegistry {
    #definitions=new Map()
    #waiters=new Map()
    #upgraded=new WeakSet()
    define(name,constructor) {
      name=String(name)
      if (!/^[a-z][.\da-z_-]*-[.\da-z_-]*$/.test(name)) failure('SyntaxError')
      if (typeof constructor!=='function') throw TypeError('Constructor expected')
      if (this.#definitions.has(name)||Array.from(this.#definitions.values()).includes(constructor)) failure('NotSupportedError')
      this.#definitions.set(name,constructor)
      for (const resolve of this.#waiters.get(name) ?? []) resolve(constructor)
      this.#waiters.delete(name)
    }
    get(name) { return this.#definitions.get(String(name)) }
    whenDefined(name) {
      name=String(name)
      if (this.get(name)) return Promise.resolve(this.get(name))
      return new Promise(resolve=>{
        if (!this.#waiters.has(name)) this.#waiters.set(name,[])
        this.#waiters.get(name).push(resolve)
      })
    }
    upgrade(root) {
      if (!this.#definitions.size) return
      for (const element of [root,...root.querySelectorAll('*')]) {
        const ctor=this.get(element.localName)
        if (!ctor || this.#upgraded.has(element)) continue
        this.#upgraded.add(element)
        const old=dom.construction
        dom.construction={element,ctor}
        try {
          Object.setPrototypeOf(element,ctor.prototype)
          if (new ctor()!==element) throw TypeError('Invalid custom element')
        } catch(error){report(error)}
        finally{dom.construction=old}
      }
    }
  }
  globalThis.CustomElementRegistry=CustomElementRegistry
  dom.registry=doc=>{
    if (!registries.has(doc)) registries.set(doc,new CustomElementRegistry())
    return registries.get(doc)
  }
  function parser(doc,frame) {
    let feed=null, current=null, point=0, ready='loading', declared=false
    function reset() {
      doc.replaceChildren()
      current=null; point=0; ready='loading'; declared=false
      feed=port.htmlStream(id(doc),!!frame)
      return doc
    }
    function advance(action, markup) {
      const stream=feed, outer=point
      let next=JSON.parse(stream(action,markup))
      for (;;) {
        if (next.doctype && !declared) {
          declared=true
          dom.installDoctype(doc,...next.doctype)
        }
        dom.collect()
        if (frame) registries.get(doc)?.upgrade(doc)
        if (!next.point || next.point===outer || stream!==feed) return
        const script=wrap(next.script), previous=current
        current=script; point=next.point
        try {
          const source=script.textContent
          const mime=(script.getAttribute('type')??'').trim().toLowerCase()
          const allowed=!frame.hasAttribute('sandbox') || frame.getAttribute('sandbox').split(/\s+/).includes('allow-scripts')
          if (allowed && !script.hasAttribute('src') && (!mime || /^(text|application)\/(java|ecma)script$/.test(mime)) &&
              doc.defaultView && dom.allowChild?.(source,script.getAttribute('nonce')??'')) {
            const win=doc.defaultView
            execute('document','window','self','globalThis','parent',source).call(win,doc,win,win,win,globalThis)
          }
        } catch(error){report(error)}
        finally{current=previous;point=outer}
        if (stream!==feed) return
        next=JSON.parse(stream('resume',''))
      }
    }
    function write(...parts) {
      if (!feed) reset()
      advance('write',parts.join(''))
    }
    function close() {
      if (!feed || point) return
      advance('close','')
      ready='complete'
      feed=null
    }
    if (frame) Object.defineProperties(doc,{
      currentScript:{get:()=>current}, readyState:{get:()=>ready},
      open:{value:reset}, write:{value:write}, writeln:{value:(...parts)=>write(...parts,'\n')}, close:{value:close}
    })
    return source=>{reset();advance('close',source);feed=null}
  }
  dom.parseHTMLDocument=(doc,source,url)=>{
    if (!Object.hasOwn(doc,'URL')) Object.defineProperties(doc,{URL:{value:url},documentURI:{value:url},baseURI:{value:url}})
    parser(doc,null)(source)
  }
  dom.attachFrame=(doc,frame)=>{
    if (doc.contentType==='text/html') parser(doc,frame)
  }
})
