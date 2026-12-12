(function linkedWindows(port,dom){
  'use strict'
  // Never import a QuickJS value from another runtime. Each facade reads the
  // original live node by ID and checks the owning generation on every read.
  const {id, list, failure} = dom
  const metadata = new WeakMap()
  dom.linkedNode = node => metadata.get(node)
  dom.linkWindows = (access,windowFor) => {
    const contexts=new Map()
    const read=(key,generation,handle,method,argument='')=>{
      const wire=access(key,generation,handle,method,argument)
      return wire==null ? undefined : JSON.parse(wire)
    }
    function context(key,expected=0) {
      const info=read(key,0,0,'owner')
      if (!info || (expected && info[0]!==expected)) return null
      const [generation,root,url]=info
      if (contexts.get(key)?.generation===generation) return contexts.get(key)
      const nodes=new Map()
      function node(handle) {
        if (!handle) return null
        if (nodes.has(handle)) return nodes.get(handle)
        const call=(property,arg='')=>{
          const value=read(key,generation,handle,property,String(arg))
          if (value===undefined) failure('SecurityError','Inactive frame document')
          return value
        }
        const [kind,name]=call('kind')
        const base=({1:HTMLElement,3:Text,8:Comment,9:Document,11:DocumentFragment})[kind]
        const value=Object.create(base.prototype)
        nodes.set(handle,value)
        metadata.set(value,{node,call})
        const getter=(property,get)=>Object.defineProperty(value,property,{get,enumerable:true})
        const method=(property,fn)=>Object.defineProperty(value,property,{value:fn})
        getter('nodeType',()=>kind)
        getter('nodeName',()=>kind===1 ? name.toUpperCase() : name)
        getter('isConnected',()=>call('isConnected'))
        getter('ownerDocument',()=>kind===9 ? null : node(root))
        for (const property of ['parentNode','firstChild','lastChild','nextSibling','previousSibling']) getter(property,()=>node(call(property)))
        getter('parentElement',()=>value.parentNode?.nodeType===1 ? value.parentNode : null)
        getter('childNodes',()=>list(()=>call('childNodes').map(node)))
        getter('children',()=>list(()=>call('childNodes').map(node).filter(n=>n.nodeType===1)))
        getter('textContent',()=>kind===9?null:call('textContent'))
        getter('nodeValue',()=>kind===3||kind===8?call('textContent'):null)
        if (kind===3||kind===8) getter('data',()=>call('textContent'))
        if (kind===1) {
          getter('localName',()=>name)
          getter('tagName',()=>name.toUpperCase())
          getter('id',()=>value.getAttribute('id')??'')
          method('getAttribute',attr=>call('getAttribute',String(attr).toLowerCase()))
          method('hasAttribute',attr=>value.getAttribute(attr)!==null)
          if (name==='template') getter('content',()=>node(call('content')))
        }
        if (kind===1||kind===9||kind===11) {
          method('querySelector',selector=>node(call('querySelector',selector)))
          method('querySelectorAll',selector=>{
            const items=call('querySelectorAll',selector).map(node)
            return list(()=>items)
          })
        }
        if (kind===9) {
          for (const key of ['URL','documentURI','baseURI']) getter(key,()=>url)
          for (const key of ['body','documentElement','head']) getter(key,()=>node(call(key)))
          getter('defaultView',()=>context(key,generation) ? windowFor(key) : null)
          method('getElementById',name=>node(call('getElementById',name)))
        }
        return value
      }
      const owner={generation,node,root,key}
      contexts.set(key,owner)
      return owner
    }
    // A linked window can publish a DOM handle, a primitive value or a
    // callable name. Host handles, closures and arbitrary object graphs
    // cannot be imported by the peer.
    function encode(value) {
      if (value instanceof Node && !metadata.has(value)) return ['node',id(value)]
      if (typeof value==='function') return ['function']
      if (value===null||['boolean','string','number'].includes(typeof value)) return ['value',value]
      return ['undefined']
    }
    function decode(packet,peer) {
      if (packet?.[0]==='value') return packet[1]
      if (packet?.[0]==='node') return peer.node(packet[1])
    }
    dom.windowProperty=(key,generation,op,wire)=>{
      const [name,args]=JSON.parse(wire)
      const peer=context(key,generation)
      if (!peer || typeof name!=='string'||!name || name.startsWith('__dp_') || !Object.hasOwn(globalThis,name)) return '[]'
      const value=globalThis[name]
      return JSON.stringify(encode(op==='call' ? Reflect.apply(value,globalThis,args.map(arg=>decode(arg,peer))) : value))
    }
    return {
      document(key){ const peer=context(key); return peer ? peer.node(peer.root) : null },
      release(key){contexts.delete(key)},
      stop(key){const peer=context(key);if (peer) read(key,peer.generation,0,'stop')},
      property(key,name){
        if (typeof name!=='string' || name.startsWith('__dp_')) return undefined
        const peer=context(key)
        if (!peer) return undefined
        const packet=read(key,peer.generation,0,'get',JSON.stringify([name]))
        if (packet?.[0]==='function') return (...args)=>decode(read(key,peer.generation,0,'call',JSON.stringify([name,args.map(encode)])),peer)
        return decode(packet,peer)
      }
    }
  }
})
