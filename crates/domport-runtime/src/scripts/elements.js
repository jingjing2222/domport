(function installScriptElements(port, dom) {
  'use strict'
  if (!port.prepareScript) return
  const {id, specialize, dispatch} = dom
  const created = new Set(), force = new Set()
  // The pending fetch owns its script even after removal from the tree.
  // Successful inline graphs release silently. Other graphs finish by event.
  const pending = new Map()
  dom.abortScripts = () => { pending.clear() }
  dom.holdScript = handle => { pending.set(handle, dom.wrap(handle)) }
  dom.releaseScript = handle => { pending.delete(handle) }
  dom.finishScript = (handle, success) => {
    try { dom.dispatchHost(handle, success ? 'load' : 'error') }
    finally { pending.delete(handle) }
  }
  class HTMLScriptElement extends HTMLElement {
    get async() { return force.has(id(this)) || this.hasAttribute('async') }
    set async(flag) { force.delete(id(this)); this.toggleAttribute('async', !!flag) }
    get defer() { return this.hasAttribute('defer') }
    set defer(flag) { this.toggleAttribute('defer', !!flag) }
    get noModule() { return this.hasAttribute('nomodule') }
    set noModule(flag) { this.toggleAttribute('nomodule', !!flag) }
    get text() { return this.textContent }
    set text(value) { this.textContent = String(value) }
    get src() { const raw = this.getAttribute('src'); return raw == null ? '' : port.resourceURL(raw) }
    set src(value) { this.setAttribute('src', value) }
    static supports(type) { return ['classic', 'module', 'importmap'].includes(String(type)) }
  }
  for (const key of ['integrity','nonce','crossOrigin','referrerPolicy','fetchPriority','charset']) {
    const name = key.toLowerCase()
    Object.defineProperty(HTMLScriptElement.prototype,key,{
      configurable:true, enumerable:true,
      get() { return this.getAttribute(name) ?? (name === 'crossorigin' ? null : '') },
      set(value) {
        if (name === 'crossorigin' && value == null) this.removeAttribute(name)
        else this.setAttribute(name, value)
      }
    })
  }
  specialize('script', HTMLScriptElement)
  globalThis.HTMLScriptElement = HTMLScriptElement

  const track = handle => { created.add(handle); force.add(handle); return handle }
  const create = port.create
  port.create = name => {
    const handle = create(name)
    return String(name).toLowerCase() === 'script' ? track(handle) : handle
  }
  const createNS = port.createNS
  port.createNS = (ns,name) => {
    const handle = createNS(ns,name)
    return ns === 'http://www.w3.org/1999/xhtml' && name === 'script' ? track(handle) : handle
  }
  dom.copyScript = (from, to) => {
    if (!(to instanceof HTMLScriptElement)) return
    const key = id(to)
    if (!created.has(id(from))) created.delete(key)
    if (!force.has(id(from))) force.delete(key)
  }
  function prepare(handle) {
    // Prevent a self-move during an inline script from preparing it twice.
    if (!created.delete(handle)) return
    if (!port.prepareScript(handle,force.has(handle))) created.add(handle)
  }
  const insert = port.insert
  port.insert = (parent,child,before) => {
    if (!created.size) return insert(parent,child,before)
    // Insertion drains a fragment. Retain its roots, never rescan siblings
    // whose script types may have changed since they were connected.
    const roots = port.kind(child) === 11 ? port.children(child) : [child]
    const result = insert(parent,child,before)
    if (!roots.length) return result
    const scripts = roots.flatMap(root => port.scriptTree(root))
    prepare(parent)
    for (const script of scripts) prepare(script)
    return result
  }
  const setText = port.setText
  port.setText = (node,text) => {
    const result = setText(node,text)
    if (created.size) prepare(port.kind(node) === 3 ? port.parent(node) : node)
    return result
  }
  for (const key of ['setAttribute','setAttributeNS']) {
    const write = port[key]
    port[key] = (...args) => {
      const result = write(...args)
      const name = key === 'setAttribute' ? args[1] : !args[1] ? args[2] : null
      if (name === 'async' && args.at(-1) != null) force.delete(args[0])
      if (name === 'src' && args.at(-1) != null) prepare(args[0])
      return result
    }
  }
  dom.scriptReport = (policy, message, filename) => {
    if (policy) {
      const event = new Event('securitypolicyviolation', { bubbles:true })
      Object.assign(event,{blockedURI:message, effectiveDirective:'script-src-elem', disposition:'enforce'})
      dispatch([document],event,true)
    } else {
      const event = new Event('error',{cancelable:true})
      Object.assign(event,{message, error:new Error(message), filename:filename ?? document.URL ?? '', lineno:0, colno:0})
      dispatch([globalThis],event,true)
    }
  }
})
