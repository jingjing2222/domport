// The native port is a lexical argument. Only wrappers and JS callbacks live here.
// Tree structure, styles, geometry and event routes belong to the Rust document.
(function installDOM(port) {
  'use strict'
  const token = Symbol()
  const ids = new WeakMap()
  const wrappers = new Map()
  const styles = new WeakMap()
  const listeners = new WeakMap()
  const events = new WeakMap()
  const handlers = new WeakMap()
  let nextListener = 1

  function id(node) {
    const value = ids.get(node)
    if (!value) throw new TypeError('Expected a node in this document')
    return value
  }
  function wrap(handle) {
    if (!handle) return null
    if (wrappers.has(handle)) return wrappers.get(handle)
    const kind = port.kind(handle)
    if (kind === 9) return document
    const node = kind === 1 ? new HTMLElement(token)
      : kind === 3 ? new Text(token)
      : new Node(token)
    ids.set(node, handle)
    wrappers.set(handle, node)
    return node
  }
  function report(error) {
    try { port.report(String(error)) } catch { port.report('Uncaught exception') }
  }

  class Event {
    constructor(type, init = {}) {
      if (!arguments.length) throw new TypeError('Event type required')
      events.set(this, {
        type: String(type), bubbles: !!init?.bubbles, cancelable: !!init?.cancelable,
        composed: !!init?.composed, timeStamp: Date.now(), target: null, currentTarget: null,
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
    composedPath() { return events.get(this).path.slice() }
  }
  for (const [i, key] of ['NONE', 'CAPTURING_PHASE', 'AT_TARGET', 'BUBBLING_PHASE'].entries()) {
    for (const target of [Event, Event.prototype]) Object.defineProperty(target, key, { value: i })
  }
  class CustomEvent extends Event {
    constructor(type, init) { super(type, init); this.detail = init?.detail ?? null }
  }
  class MouseEvent extends Event {
    constructor(type, init = {}) {
      super(type, init)
      this.clientX = this.x = Number(init?.clientX ?? 0)
      this.clientY = this.y = Number(init?.clientY ?? 0)
      this.button = Number(init?.button ?? 0)
      this.buttons = Number(init?.buttons ?? 0)
      this.detail = Number(init?.detail ?? 0)
    }
  }
  function remove(target, record) {
    if (record.removed) return
    record.removed = true
    const list = listeners.get(target)
    if (ids.has(target)) port.unlisten(id(target), record.type, record.key)
    list.splice(list.indexOf(record), 1)
    if (record.signal) record.signal.removeEventListener('abort', record.abort)
  }
  class EventTarget {
    addEventListener(type, callback, options) {
      if (callback == null) return
      if (typeof callback !== 'function' && typeof callback !== 'object') throw new TypeError('Listener expected')
      type = String(type)
      const capture = typeof options === 'boolean' ? options : !!options?.capture
      const once = !!options?.once, passive = !!options?.passive, signal = options?.signal
      if (signal?.aborted) return
      const list = listeners.get(this) ?? []
      if (list.some(item => item.type === type && item.callback === callback && item.capture === capture)) return
      const record = { key: nextListener++, type, callback, capture, once, passive, signal }
      if (ids.has(this)) port.listen(id(this), type, record.key, capture, once, passive)
      list.push(record)
      listeners.set(this, list)
      if (signal) {
        record.abort = () => remove(this, record)
        signal.addEventListener('abort', record.abort, { once: true })
      }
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
      if (state.dispatching) throw new DOMException('Event is already being dispatched', 'InvalidStateError')
      if (ids.has(this)) {
        const path = port.path(id(this), state.type)
        return dispatch(path.map(wrap), event, false)
      }
      return dispatch(this === document ? [this, globalThis] : [this], event, false)
    }
  }
  function dispatch(path, event, trusted) {
    const e = events.get(event)
    if (ids.has(path.at(-1)) && path.at(-1) === document.body && !path.includes(document)) path.push(document)
    if (path.at(-1) === document) path.push(globalThis)
    Object.assign(e, { trusted, target: path[0], path, dispatching: true })
    function invoke(target, capture, phase) {
      if (e.stop) return
      e.phase = phase
      e.currentTarget = target
      // Freeze listeners per invocation. Registration on a later ancestor
      // is visible during bubbling, even if the path itself is already fixed.
      const list = listeners.get(target)?.slice() ?? []
      for (const entry of list) {
        if (e.immediate) break
        if (entry.removed || entry.type !== e.type || entry.capture !== capture) continue
        if (entry.once) remove(target, entry)
        e.passive = entry.passive
        try {
          if (typeof entry.callback === 'function') entry.callback.call(target, event)
          else entry.callback.handleEvent(event)
        } catch (error) { report(error) }
        finally { e.passive = false }
      }
    }
    try {
      for (let i = path.length - 1; i >= 0 && !e.stop; --i) invoke(path[i], true, i === 0 ? 2 : 1)
      for (let i = 0; i < path.length && !e.stop && (i === 0 || e.bubbles); ++i) invoke(path[i], false, i === 0 ? 2 : 3)
      return !e.canceled
    } finally {
      Object.assign(e, { dispatching: false, phase: 0, currentTarget: null, path: [], stop: false, immediate: false })
    }
  }

  class DOMException extends Error {
    constructor(message = '', name = 'Error') { super(String(message)); this.name = String(name) }
  }
  class Node extends EventTarget {
    constructor(secret) {
      super()
      if (secret !== token) throw new TypeError('Illegal constructor')
    }
    get nodeType() { return this === document ? 9 : port.kind(id(this)) }
    get nodeName() {
      if (this === document) return '#document'
      const name = port.name(id(this))
      return this.nodeType === 1 ? name.toUpperCase() : name
    }
    get ownerDocument() { return this === document ? null : document }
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
        if (node === document || (!ids.has(document) && node === document.body)) return true
      }
      return false
    }
    get nodeValue() { return this === document ? null : port.data(id(this)) ?? null }
    set nodeValue(value) { if ([3, 8].includes(this.nodeType)) port.setText(id(this), String(value ?? '')) }
    get textContent() {
      if (this.nodeType === 9) return null
      if ([3, 8].includes(this.nodeType)) return this.nodeValue
      return this.childNodes.filter(n => n.nodeType !== 8).map(n => n.textContent).join('')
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
  for (const [name, value] of Object.entries({ ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 })) {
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
  function cssName(key) { return key.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase()) }
  function inlineStyle(node) {
    const handle = id(node)
    const methods = {
      getPropertyValue(name) { return port.style(handle, String(name)) },
      setProperty(name, value) { port.setStyle(handle, String(name), String(value ?? '')) },
      removeProperty(name) { const old = this.getPropertyValue(name); this.setProperty(name, ''); return old },
      get cssText() { return node.getAttribute('style') ?? '' },
      set cssText(value) { node.setAttribute('style', value) }
    }
    return new Proxy(methods, {
      get(obj, key) {
        if (typeof key !== 'string' || key in obj) return obj[key]
        return obj.getPropertyValue(cssName(key))
      },
      set(obj, key, value) {
        if (typeof key !== 'string' || key in obj) return Reflect.set(obj, key, value)
        obj.setProperty(cssName(key), value)
        return true
      }
    })
  }
  class Element extends Node {
    get localName() { return port.name(id(this)) }
    get tagName() { return this.nodeName }
    get namespaceURI() { return 'http://www.w3.org/1999/xhtml' }
    get id() { return this.getAttribute('id') ?? '' }
    set id(value) { this.setAttribute('id', value) }
    get className() { return this.getAttribute('class') ?? '' }
    set className(value) { this.setAttribute('class', value) }
    getAttribute(name) { return port.attribute(id(this), String(name).toLowerCase()) ?? null }
    hasAttribute(name) { return this.getAttribute(name) !== null }
    getAttributeNames() { return port.attributes(id(this)) }
    setAttribute(name, value) { port.setAttribute(id(this), String(name).toLowerCase(), String(value)) }
    removeAttribute(name) { port.setAttribute(id(this), String(name).toLowerCase(), null) }
    getBoundingClientRect() {
      const [x, y, width, height] = port.frame(id(this))
      return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height }
    }
  }
  class HTMLElement extends Element {
    get style() {
      if (!styles.has(this)) styles.set(this, inlineStyle(this))
      return styles.get(this)
    }
    set style(value) { this.style.cssText = value }
    get offsetWidth() { return port.width(id(this)) }
    get offsetHeight() { return Math.round(port.frame(id(this))[3]) }
    get onclick() { return handlers.get(this)?.value ?? null }
    set onclick(value) {
      const previous = handlers.get(this)
      if (previous) this.removeEventListener('click', previous.run)
      handlers.delete(this)
      if (typeof value !== 'function') return
      const run = event => { if (value.call(this, event) === false) event.preventDefault() }
      handlers.set(this, { value, run })
      this.addEventListener('click', run)
    }
    click() { this.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })) }
  }
  class Document extends Node {
    get defaultView() { return globalThis }
    get body() { return wrap(port.body()) }
    get documentElement() { return this.childNodes.find(child => child.nodeType === 1) ?? null }
    get head() { return this.documentElement?.children.find(child => child.localName === 'head') ?? null }
    get childNodes() {
      if (ids.has(this)) return port.children(id(this)).map(wrap)
      return this.body ? [this.body] : []
    }
    createElement(name) {
      if (!arguments.length) throw new TypeError('Tag name required')
      return wrap(port.create(String(name)))
    }
    createTextNode(value) { return wrap(port.text(String(value))) }
    getElementById(value) {
      const key = String(value)
      if (!key || !this.documentElement) return null
      const stack = [this.documentElement]
      while (stack.length) {
        const current = stack.pop()
        if (current.id === key) return current
        for (const child of current.children.reverse()) stack.push(child)
      }
      return null
    }
  }
  const document = new Document(token)
  const root = port.document()
  if (root) {
    ids.set(document, root)
    wrappers.set(root, document)
  }
  const window = globalThis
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
  return function trustedClick(path, clientX, clientY, timeStamp) {
    const event = new MouseEvent('click', { clientX, clientY, bubbles: true, cancelable: true, composed: true, detail: 1 })
    events.get(event).timeStamp = timeStamp
    return dispatch(path.map(wrap), event, true)
  }
})
