// The native port is a lexical argument. Only wrappers and JS callbacks live here.
// Tree structure, styles, geometry and event routes belong to the Rust document.
(function installDOM(port) {
  'use strict'
  const token = Symbol()
  const ids = new WeakMap()
  // Numeric native handles cannot be weak keys. Only a live JS object,
  // its DOM component or the document keeps a wrapper reachable.
  const wrappers = new Map()
  const Reference = WeakRef
  const deref = Function.call.bind(Reference.prototype.deref)
  const retire = new FinalizationRegistry(entry => {
    if (wrappers.get(entry.handle) === entry) wrappers.delete(entry.handle)
    for (const [key, registration] of entry.registrations ?? []) {
      registration.forgetAbort?.()
      port.unlisten(entry.handle, registration.type, key)
    }
  })
  let retain
  const listeners = new WeakMap()
  const events = new WeakMap()
  const targets = new WeakSet()
  const api = { id, wrap, report, ids, events, targets, dispatch, token }
  let nextListener = 1

  function id(node) {
    const value = ids.get(node)
    if (!value) throw new TypeError('Expected a node in this document')
    return value
  }
  function cache(handle, node) {
    ids.set(node, handle)
    const entry = { handle, ref: new Reference(node) }
    wrappers.set(handle, entry)
    retire.register(node, entry)
  }
  function cached(handle) {
    const entry = wrappers.get(handle)
    return entry && deref(entry.ref)
  }
  function create(handle) {
    const kind = port.kind(handle)
    if (kind === 9 && handle === root) return document
    const node = api.factory ? api.factory(handle, kind) : kind === 1 ? new HTMLElement(token)
      : kind === 3 ? new Text(token)
      : new Node(token)
    cache(handle, node)
    return node
  }
  function created(owner, handle) {
    if (owner !== document) port.adopt(id(owner), handle)
    return wrap(handle)
  }
  api.created = created
  function link(handle, node) {
    // Walk only until reaching a previously materialized ancestor. The
    // native tree supplies all topology, order and mutation information.
    while (node !== document) {
      const parent = port.parent(handle)
      if (!parent) {
        retain(node, !root && handle === port.body() ? document : null)
        break
      }
      const existing = cached(parent)
      const owner = existing ?? create(parent)
      retain(node, owner)
      if (existing) break
      handle = parent
      node = owner
    }
  }
  function wrap(handle) {
    if (!handle) return null
    const existing = cached(handle)
    if (existing) return existing
    const node = create(handle)
    link(handle, node)
    return node
  }
  api.relink = (handles, retained) => {
    for (const handle of handles) {
      const node = cached(handle)
      if (!node) continue
      // A removed node can lose its last strong reference when its old
      // parent releases it. Keep that same wrapper for pending records.
      retained?.push(node)
      link(handle, node)
    }
  }
  function report(error) {
    try { port.report(String(error)) } catch { port.report('Uncaught exception') }
  }

  class Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      events.set(this, {
        type: String(type), bubbles: !!init?.bubbles, cancelable: !!init?.cancelable,
        composed: !!init?.composed, timeStamp: api.eventNow?.() ?? Date.now(), target: null, currentTarget: null,
        phase: 0, dispatching: false, trusted: false, path: [], canceled: false,
        passive: false, stop: false, immediate: false
      })
      Object.defineProperty(this, 'isTrusted', { enumerable: true, get: () => events.get(this).trusted })
    }
    get type() { return events.get(this).type }
    get target() { return events.get(this).target }
    get srcElement() { return this.target }
    get currentTarget() { return events.get(this).currentTarget }
    get eventPhase() { return events.get(this).phase }
    get bubbles() { return events.get(this).bubbles }
    get cancelable() { return events.get(this).cancelable }
    get composed() { return events.get(this).composed }
    get timeStamp() { return events.get(this).timeStamp }
    get defaultPrevented() { return events.get(this).canceled }
    get cancelBubble() { return events.get(this).stop }
    set cancelBubble(v) { if (v) this.stopPropagation() }
    get returnValue() { return !this.defaultPrevented }
    set returnValue(v) { if (!v) this.preventDefault() }
    preventDefault() {
      const e = events.get(this)
      if (e.cancelable && !e.passive) e.canceled = true
    }
    stopPropagation() { events.get(this).stop = true }
    stopImmediatePropagation() {
      const e = events.get(this)
      e.immediate = e.stop = true
    }
    initEvent(type, bubbles = false, cancelable = false) {
      const e = events.get(this)
      if (!e.dispatching) Object.assign(e, { type, bubbles, cancelable, trusted: false, target: null,
        uninitialized: false, canceled: false, stop: false, immediate: false })
    }
    composedPath() { return events.get(this).path.slice() }
  }
  for (const [i, key] of ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE'].entries()) {
    for (const target of [Event, Event.prototype]) Object.defineProperty(target, key, { value: i })
  }
  class CustomEvent extends Event {
    constructor(type, init) { super(type, init); events.get(this).detail = init?.detail ?? null }
    get detail() { return events.get(this).detail }
    initCustomEvent(type, bubbles, cancelable, detail) {
      if (events.get(this).dispatching) return
      this.initEvent(type, bubbles, cancelable)
      events.get(this).detail = detail
    }
  }
  class MouseEvent extends Event {
    constructor(type, init = {}) {
      super(type, init)
      events.get(this).clientX = Number(init?.clientX ?? 0)
      events.get(this).clientY = Number(init?.clientY ?? 0)
      events.get(this).button = Number(init?.button ?? 0)
      events.get(this).buttons = Number(init?.buttons ?? 0)
      events.get(this).relatedTarget = init?.relatedTarget ?? null
      this.detail = Number(init?.detail ?? 0)
      for (const name of ['ctrlKey','altKey','shiftKey','metaKey']) this[name] = !!init?.[name]
    }
    get clientX() { return events.get(this).clientX }
    get clientY() { return events.get(this).clientY }
    get x() { return this.clientX }
    get y() { return this.clientY }
    get button() { return events.get(this).button }
    get buttons() { return events.get(this).buttons }
    get relatedTarget() { return events.get(this).relatedTarget }
  }
  function remove(target, record) {
    if (record.removed) return
    record.removed = true
    const list = listeners.get(target)
    if (ids.has(target)) {
      port.unlisten(id(target), record.type, record.key)
      wrappers.get(id(target)).registrations?.delete(record.key)
    }
    list.splice(list.indexOf(record), 1)
    record.forgetAbort?.()
  }
  function abortStep(target, record) {
    // A long-lived controller must not itself keep a removed node or the
    // listener's captured state alive.
    const receiver = new Reference(target)
    const item = new Reference(record)
    return () => {
      const live = deref(receiver)
      const entry = deref(item)
      if (live && entry) remove(live, entry)
    }
  }
  class EventTarget {
    constructor() { targets.add(this) }
    addEventListener(type, callback, options) {
      if (callback == null) return
      if (typeof callback !== 'function' && typeof callback !== 'object') throw new TypeError('Listener expected')
      type = String(type)
      api.syncHandler?.(this, type)
      const capture = typeof options === 'boolean' ? options : !!options?.capture
      const once = !!options?.once, passive = !!options?.passive, signal = options?.signal
      if (signal?.aborted) return
      const list = listeners.get(this) ?? []
      if (list.some(item => item.type === type && item.callback === callback && item.capture === capture)) return
      const record = { key: nextListener++, type, callback, capture, once, passive, signal }
      const registration = { type }
      if (ids.has(this)) {
        port.listen(id(this), type, record.key, capture, once, passive)
        const entry = wrappers.get(id(this))
        entry.registrations ??= new Map()
        entry.registrations.set(record.key, registration)
      }
      list.push(record)
      listeners.set(this, list)
      if (signal) record.forgetAbort = registration.forgetAbort = api.onAbort(signal, abortStep(this, record))
    }
    removeEventListener(type, callback, options) {
      type = String(type)
      const capture = typeof options === 'boolean' ? options : !!options?.capture
      const item = listeners.get(this)?.find(r => r.type === type && r.callback === callback && r.capture === capture)
      if (item) remove(this, item)
    }
    dispatchEvent(event) {
      const state = events.get(event)
      if (!state) throw new TypeError('Event expected')
      if (state.dispatching || state.uninitialized) throw new DOMException('Event is already being dispatched', 'InvalidStateError')
      if (ids.has(this)) {
        const path = port.path(id(this), state.type).map(wrap)
        if (state.composed) api.extendComposedPath?.(path)
        if (state.type === 'click' && event instanceof MouseEvent && state.button === 0 &&
            api.activateCheckable && this.localName === 'input') {
          return api.activateCheckable(this, state.timeStamp, () => dispatch(path, event, false))
        }
        return dispatch(path, event, false)
      }
      return dispatch(this === document ? [this, globalThis] : [this], event, false)
    }
  }
  function dispatch(path, event, trusted) {
    const e = events.get(event)
    if (!ids.has(document) && ids.has(path.at(-1)) && path.at(-1) === document.body && !path.includes(document)) path.push(document)
    if (path.at(-1) === document && e.type !== 'load') path.push(globalThis)
    Object.assign(e, { trusted, target: path[0], path, dispatching: true, listenerThrew: false })
    function invoke(target, capture, phase) {
      if (e.stop) return
      e.phase = phase
      e.currentTarget = target
      // Freeze listeners per invocation. Registration on a later ancestor
      // is visible during bubbling, even if the path itself is already fixed.
      if (!capture) api.syncHandler?.(target,e.type)
      const list = listeners.get(target)?.slice() ?? []
      for (const entry of list) {
        if (e.immediate) break
        if (entry.removed || entry.type !== e.type || entry.capture !== capture) continue
        if (entry.once) remove(target, entry)
        e.passive = entry.passive
        try {
          if (typeof entry.callback === 'function') entry.callback.call(target, event)
          else entry.callback.handleEvent(event)
        } catch (error) { e.listenerThrew = true; report(error) }
        finally { e.passive = false }
      }
    }
    try {
      for (let i = path.length - 1; i >= 0 && !e.stop; --i) invoke(path[i], true, i === 0 ? 2 : 1)
      for (let i = 0; i < path.length && !e.stop && (i === 0 || e.bubbles); ++i) invoke(path[i], false, i === 0 ? 2 : 3)
      if (!e.canceled && e.type === 'click' && api.activationBehavior) {
        try { api.activationBehavior(path, event) } catch (error) { report(error) }
      }
      return !e.canceled
    } finally {
      Object.assign(e, { dispatching: false, phase: 0, currentTarget: null, path: [], stop: false, immediate: false })
    }
  }

  class DOMException extends Error {
    constructor(message = '', name = 'Error') { super(String(message)); this.name = String(name) }
  }
  class Node extends EventTarget {
    // These edges protect properties and callbacks even if the only
    // remaining reference to a detached subtree is one of its descendants.
    #owner
    #dependents
    static {
      retain = (node, owner) => {
        if (node.#owner === owner) return
        node.#owner?.#dependents.delete(node)
        node.#owner = owner
        if (owner) {
          owner.#dependents ??= new Set()
          owner.#dependents.add(node)
        }
      }
    }
    constructor(secret) {
      super()
      if (secret !== token) throw new TypeError('Illegal constructor')
    }
    get nodeType() { return this === document ? 9 : port.kind(id(this)) }
    get nodeName() {
      if (this === document) return '#document'
      if (this.nodeType !== 1) return port.name(id(this))
      const name = this.prefix ? this.prefix + ':' + this.localName : this.localName
      return this.namespaceURI === 'http://www.w3.org/1999/xhtml' && (this.ownerDocument?.contentType ?? 'text/html') === 'text/html' ? name.replace(/[a-z]/g, c => c.toUpperCase()) : name
    }
    get ownerDocument() {
      if (this.nodeType === 9) return null
      return port.nodeDocument ? wrap(port.nodeDocument(id(this))) : document
    }
    get parentNode() { return this === document ? null : wrap(port.parent(id(this))) }
    get parentElement() { const parent = this.parentNode; return parent?.nodeType === 1 ? parent : null }
    get childNodes() { return port.children(id(this)).map(wrap) }
    get children() { return this.childNodes.filter(node => node.nodeType === 1) }
    get firstChild() { return this.childNodes[0] ?? null }
    get lastChild() { return this.childNodes.at(-1) ?? null }
    get firstElementChild() { return this.children[0] ?? null }
    get lastElementChild() { return this.children.at(-1) ?? null }
    get childElementCount() { return this.children.length }
    get nextSibling() { return this.sibling(1) }
    get previousSibling() { return this.sibling(-1) }
    sibling(step) {
      const siblings = this.parentNode?.childNodes
      return siblings?.[siblings.indexOf(this) + step] ?? null
    }
    get isConnected() {
      for (let node = this; node; node = node.parentNode) {
        if (node.nodeType === 9 || (!ids.has(document) && node === document.body)) return true
      }
      return false
    }
    get nodeValue() { return this === document ? null : port.data(id(this)) ?? null }
    set nodeValue(value) { if ([3, 4, 7, 8].includes(this.nodeType)) port.setText(id(this), String(value ?? '')) }
    get textContent() {
      if (this.nodeType === 9) return null
      if ([3, 4, 7, 8].includes(this.nodeType)) return this.nodeValue
      return Array.from(this.childNodes).filter(n => ![7,8,10].includes(n.nodeType)).map(n => n.textContent).join('')
    }
    set textContent(value) { if (this !== document) port.setText(id(this), String(value ?? '')) }
    appendChild(child) { return this.insertBefore(child, null) }
    insertBefore(child, before) { port.insert(id(this), id(child), before == null ? 0 : id(before)); return child }
    removeChild(child) { port.remove(id(this), id(child)); return child }
    remove() { this.parentNode?.removeChild(this) }
    hasChildNodes() { return this.firstChild !== null }
    contains(other) {
      for (let cursor = other; cursor; cursor = cursor.parentNode) if (cursor === this) return true
      return false
    }
  }
  for (const [name, value] of Object.entries({ ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 })) {
    for (const target of [Node, Node.prototype]) Object.defineProperty(target, name, { value })
  }
  class Text extends Node {
    constructor(value = '') {
      super(token)
      if (value !== token) return document.createTextNode(value)
    }
    get data() { return this.nodeValue }
    set data(value) { this.nodeValue = value }
    get length() { return this.data.length }
  }
  const attributeName = (element, name) => element.namespaceURI === 'http://www.w3.org/1999/xhtml'
    ? String(name).replace(/[A-Z]/g, c => c.toLowerCase()) : String(name)
  class Element extends Node {
    get localName() { return port.name(id(this)) }
    get tagName() { return this.nodeName }
    get namespaceURI() { return 'http://www.w3.org/1999/xhtml' }
    get id() { return this.getAttribute('id') ?? '' }
    set id(value) { this.setAttribute('id', value) }
    get className() { return this.getAttribute('class') ?? '' }
    set className(value) { this.setAttribute('class', value) }
    getAttribute(name) { return port.attribute(id(this), attributeName(this, name)) ?? null }
    hasAttribute(name) { return this.getAttribute(name) !== null }
    getAttributeNames() { return port.attributes(id(this)) }
    setAttribute(name, value) { port.setAttribute(id(this), attributeName(this, name), String(value)) }
    removeAttribute(name) { port.setAttribute(id(this), attributeName(this, name), null) }
  }
  class HTMLElement extends Element {
    constructor(secret) {
      if (secret!==token && api.construction?.ctor===new.target) {
        const element=api.construction.element
        api.construction=null
        return element
      }
      super(secret)
    }
    get offsetWidth() { return port.width(id(this)) }
    get offsetHeight() { return Math.round(port.frame(id(this))[3]) }
    click() { this.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })) }
  }
  class Document extends Node {
    constructor(secret) {
      super(token)
      if (secret !== token) return api.newDocument('application/xml')
    }
    get defaultView() { return this === document ? globalThis : null }
    get body() {
      return this === document ? wrap(port.body())
        : this.documentElement?.children.find(n => n.localName === 'body' || n.localName === 'frameset') ?? null
    }
    get documentElement() { return this.childNodes.find(child => child.nodeType === 1) ?? null }
    get head() { return this.documentElement?.children.find(child => child.localName === 'head') ?? null }
    get childNodes() {
      if (ids.has(this)) return port.children(id(this)).map(wrap)
      return this.body ? [this.body] : []
    }
    createElement(name) {
      if (!arguments.length) throw new TypeError('Tag name required')
      return created(this, port.create(String(name)))
    }
    createTextNode(value) { return created(this, port.text(String(value))) }
    getElementById(value) {
      const key = String(value)
      if (port.elementById && ids.has(this)) return wrap(port.elementById(id(this),key))
      if (!key || !this.documentElement) return null
      const stack = [this.documentElement]
      while (stack.length) {
        const current = stack.pop()
        if (current.id === key) return current
        for (const child of Array.from(current.children).reverse()) stack.push(child)
      }
      return null
    }
  }
  const document = new Document(token)
  const root = port.document()
  if (root) {
    cache(root, document)
  }
  const window = globalThis
  targets.add(window)
  Object.assign(window, {
    window, self: window, EventTarget, Event, CustomEvent, MouseEvent, DOMException,
    Node, Text, Element, HTMLElement, Document, document,
    console: {
      error(...args) { report(args.join(' ')) },
      warn(...args) { report(args.join(' ')) },
      log(...args) { report(args.join(' ')) },
      assert(test, ...args) { if (!test) report('Assertion failed ' + args.join(' ')) }
    },
    queueMicrotask(callback) {
      if (typeof callback !== 'function') throw new TypeError('Function expected')
      Promise.resolve().then(() => { try { callback() } catch (error) { report(error) } })
    }
  })
  for (const key of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
    window[key] = EventTarget.prototype[key].bind(window)
  }
  api.click = function trustedClick(path, clientX, clientY, timeStamp) {
    const event = new MouseEvent('click', { clientX, clientY, bubbles: true, cancelable: true, composed: true, detail: 1 })
    events.get(event).timeStamp = timeStamp
    return dispatch(path.map(wrap), event, true)
  }
  return api
})
