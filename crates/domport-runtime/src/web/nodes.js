(function installNodes(port, dom) {
  'use strict'
  const NativeText = Text
  const { id, ids, wrap, token, events } = dom
  const brands = dom.brands = Object.create(null)
  const define = dom.define = (prototype, api) => Object.defineProperties(prototype, Object.getOwnPropertyDescriptors(api))
  const failure = dom.failure = (name, message) => { throw new DOMException(message, name) }
  const names = {
    Hierarchy: 'HierarchyRequestError', NotFound: 'NotFoundError', Syntax: 'SyntaxError',
    WrongDocument: 'WrongDocumentError', Quota: 'QuotaExceededError', Denied: 'SecurityError',
    Unsupported: 'NotSupportedError', Closed: 'InvalidStateError', Stale: 'InvalidStateError'
  }
  const codes = ['','IndexSizeError','','HierarchyRequestError','WrongDocumentError','InvalidCharacterError','',
    'NoModificationAllowedError','NotFoundError','NotSupportedError','InUseAttributeError','InvalidStateError',
    'SyntaxError','InvalidModificationError','NamespaceError','InvalidAccessError','','','SecurityError',
    'NetworkError','AbortError','URLMismatchError','QuotaExceededError','TimeoutError','InvalidNodeTypeError','DataCloneError']
  define(DOMException.prototype, { get code() { return Math.max(0, codes.indexOf(this.name)) } })
  for (const [i, name] of codes.entries()) if (name) {
    const key = name.replace(/Error$/, '_ERR').replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()
    for (const target of [DOMException, DOMException.prototype]) Object.defineProperty(target, key, { value: i })
  }
  for (const [kind, native] of Object.entries(port)) {
    if (typeof native !== 'function') continue
    port[kind] = (...args) => {
      try { return native(...args) }
      catch (error) {
        const name = error.message === 'Syntax' && ['create','createNS','setAttribute'].includes(kind)
          ? 'InvalidCharacterError' : names[error.message]
        if (name) failure(name, error.message)
        throw error
      }
    }
  }

  const indexed = (target, read, named = false) => {
    function index(key) { return typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) }
    return new Proxy(target, {
      get(obj, key, receiver) {
        if (index(key)) return read()[key]
        if (key in obj || !named || typeof key !== 'string') return Reflect.get(obj, key, receiver)
        return (named === 'attributes' ? receiver.getNamedItem(key) : receiver.namedItem(key)) ?? undefined
      },
      set(obj, key, value, receiver) { return !index(key) && Reflect.set(obj, key, value, receiver) },
      has(obj, key) { return index(key) ? +key < read().length : key in obj },
      ownKeys(obj) { return [...Object.keys(read()), ...Reflect.ownKeys(obj)] },
      getOwnPropertyDescriptor(obj, key) {
        if (!index(key)) return Object.getOwnPropertyDescriptor(obj, key)
        const values = read()
        if (+key < values.length) return { configurable: true, enumerable: true, value: values[key] }
      }
    })
  }
  const collections = new WeakMap()
  function collection(target, secret, read, html) {
    if (secret !== token) throw new TypeError('Illegal constructor')
    const proxy = indexed(target, read, html)
    collections.set(proxy, read)
    return proxy
  }
  class NodeList {
    constructor(secret, read) { return collection(this, secret, read, false) }
    get length() { return collections.get(this)().length }
    item(index) { return this[index] ?? null }
  }
  class HTMLCollection {
    constructor(secret, read) { return collection(this, secret, read, true) }
    get length() { return collections.get(this)().length }
    item(index) { return this[index] ?? null }
    namedItem(name) { return name && this.find(n => n.id === name || n.getAttribute('name') === name) || null }
  }
  brands.NodeList = brands.HTMLCollection = collections
  for (const proto of [NodeList.prototype, HTMLCollection.prototype]) {
    for (const method of [Symbol.iterator, 'values','keys','entries','forEach','indexOf','at','find','filter','map']) {
      Object.defineProperty(proto, method, { configurable: true, writable: true, value: Array.prototype[method] })
    }
  }
  const list = dom.list = read => new NodeList(token, read)
  dom.elements = read => new HTMLCollection(token, read)
  const readChildren = parent => {
    if (parent === document && !ids.has(parent)) return parent.body ? [parent.body] : []
    return port.children(id(parent)).map(wrap)
  }
  delete Document.prototype.childNodes

  for (const [name, value] of Object.entries({ DISCONNECTED:1, PRECEDING:2, FOLLOWING:4, CONTAINS:8, CONTAINED_BY:16, IMPLEMENTATION_SPECIFIC:32 })) {
    for (const target of [Node, Node.prototype]) Object.defineProperty(target, 'DOCUMENT_POSITION_' + name, { value })
  }
  function ancestors(node) {
    const path = []
    for (let parent = node; parent; parent = parent.parentNode) path.unshift(parent)
    return path
  }
  const asNode = n => typeof n === 'string' ? document.createTextNode(n) : n
  function combine(nodes) {
    if (nodes.length === 1) return asNode(nodes[0])
    const fragment = document.createDocumentFragment()
    for (const node of nodes) fragment.appendChild(asNode(node))
    return fragment
  }
  function validate(parent, child, replaceAll = false, replace = null) {
    if (child.contains(parent) || child.nodeType === 2 || child.nodeType === 9 || ![1,9,11].includes(parent.nodeType)) failure('HierarchyRequestError')
    if (parent.nodeType === 9) {
      let root = !replaceAll && parent.documentElement && parent.documentElement !== replace && parent.documentElement !== child
      for (const n of child.nodeType === 11 ? child.childNodes : [child]) {
        if (n.nodeType === 3 || (n.nodeType === 1 && root)) failure('HierarchyRequestError')
        if (n.nodeType === 1) root = true
      }
    }
  }
  define(Node.prototype, {
    get childNodes() { return list(() => readChildren(this)) },
    isSameNode(other) { return this === other },
    isEqualNode(other) {
      if (!other || this.nodeType !== other.nodeType || this.nodeName !== other.nodeName ||
          this.namespaceURI !== other.namespaceURI || other.nodeValue !== this.nodeValue ||
          this.childNodes.length !== other.childNodes.length) return false
      if (this.nodeType === 1 && (this.getAttributeNames().length !== other.getAttributeNames().length ||
          dom.attributes(this).some(([ns, local,, value]) => other.getAttributeNS(ns, local) !== value))) return false
      return readChildren(this).every((child, i) => child.isEqualNode(other.childNodes[i]))
    },
    getRootNode() { return ancestors(this)[0] },
    compareDocumentPosition(other) {
      if (this === other) return 0
      const a = ancestors(this), b = ancestors(other)
      if (a[0] !== b[0]) return 33 | (id(a[0]) < id(b[0]) ? 4 : 2)
      let i = 0
      while (a[i] === b[i]) ++i
      if (!a[i]) return 20
      if (!b[i]) return 10
      const nodes = a[i - 1].childNodes
      return nodes.indexOf(a[i]) < nodes.indexOf(b[i]) ? 4 : 2
    },
    cloneNode(deep) {
      let clone
      const document = this.ownerDocument
      switch (this.nodeType) {
        case 1:
          clone = document.createElementNS(this.namespaceURI, this.prefix ? this.prefix + ':' + this.localName : this.localName)
          for (const [ns,, name, value] of dom.attributes(this)) {
            if (port.setAttributeNS) port.setAttributeNS(id(clone), ns, name, value)
            else clone.setAttribute(name, value)
          }
          // Reflected values already came through the attribute list. A clean
          // input and an option with only text must keep following their defaults.
          if (this instanceof HTMLInputElement && Object.hasOwn(this, '_value')) clone.value = this.value
          if (port.copyControl) port.copyControl(id(this), id(clone))
          else if (this instanceof HTMLInputElement) clone.checked = this.checked
          dom.copyScript?.(this,clone)
          break
        case 3: return document.createTextNode(this.data)
        case 4: return document.createCDATASection(this.data)
        case 7: return document.createProcessingInstruction(this.target,this.data)
        case 8: return document.createComment(this.data)
        case 9: clone = dom.newDocument(this.contentType); break
        case 10: return document.implementation.createDocumentType(this.name,this.publicId,this.systemId)
        case 11: clone = document.createDocumentFragment(); break
        default: failure('NotSupportedError', 'Cannot clone a document into itself')
      }
      if (deep) {
        const source = this.content ?? this
        for (const child of source.childNodes) (clone.content ?? clone).appendChild(child.cloneNode(true))
      }
      return clone
    },
    replaceChild(node, child) {
      if (child.parentNode !== this) failure('NotFoundError')
      validate(this, node, false, child)
      let before = child.nextSibling
      if (before === node) before = node.nextSibling
      if (node.parentNode) node.parentNode.removeChild(node)
      dom.replace(this, () => {
        if (child.parentNode === this) this.removeChild(child)
        this.insertBefore(node, before)
      })
      return child
    },
    normalize() {
      for (let child = this.firstChild; child;) {
        if (child.nodeType !== 3) child.normalize()
        else if (!child.data) {
          const next = child.nextSibling
          child.remove()
          child = next
          continue
        } else {
          const merge = []
          for (let n = child.nextSibling; n?.nodeType === 3; n = n.nextSibling) merge.push(n)
          if (merge.length) {
            child.appendData(merge.map(node => node.data).join(''))
            for (const node of merge) node.remove()
          }
        }
        child = child.nextSibling
      }
    }
  })
  const parent = {
    get children() { return dom.elements(() => readChildren(this).filter(child => child.nodeType === 1)) },
    prepend(...nodes) { this.insertBefore(combine(nodes), this.firstChild) },
    append(...nodes) { this.appendChild(combine(nodes)) },
    replaceChildren(...nodes) {
      const value = combine(nodes)
      validate(this, value, true)
      dom.replace(this, () => {
        if (this.nodeType !== 9) this.textContent = ''
        else while (this.lastChild) this.removeChild(this.lastChild)
        this.appendChild(value)
      })
    },
    querySelector(selector) { return wrap(port.query(id(this), selector)) },
    querySelectorAll(selector) {
      const snapshot = port.queryAll(id(this), selector).map(wrap)
      return list(() => snapshot)
    }
  }
  const child = {
    get previousElementSibling() {
      let node = this.previousSibling
      while (node && node.nodeType !== 1) node = node.previousSibling
      return node
    },
    get nextElementSibling() {
      let node = this.nextSibling
      while (node && node.nodeType !== 1) node = node.nextSibling
      return node
    },
    before(...nodes) {
      const p = this.parentNode
      if (!p) return
      let previous = this.previousSibling
      while (previous && nodes.includes(previous)) previous = previous.previousSibling
      const node = combine(nodes)
      p.insertBefore(node, previous ? previous.nextSibling : p.firstChild)
    },
    after(...nodes) {
      const p = this.parentNode
      if (!p) return
      let next = this.nextSibling
      while (next && nodes.includes(next)) next = next.nextSibling
      p.insertBefore(combine(nodes), next)
    },
    replaceWith(...nodes) {
      const p = this.parentNode
      if (!p) return
      let next = this.nextSibling
      while (next && nodes.includes(next)) next = next.nextSibling
      const node = combine(nodes)
      if (this.parentNode === p) p.replaceChild(node, this)
      else p.insertBefore(node, next)
    }
  }
  class DocumentFragment extends Node {
    constructor(secret) {
      super(token)
      if (secret !== token) return document.createDocumentFragment()
    }
    getElementById(name) { return dom.descendants(this).find(n => n.id && n.id === name) ?? null }
  }
  class CharacterData extends Node {
    get data() { return this.nodeValue }
    set data(value) { this.nodeValue = value }
    get length() { return this.data.length }
    substringData(offset, count) {
      if (offset > this.length) failure('IndexSizeError')
      return this.data.slice(offset, offset + count)
    }
    appendData(value) { this.replaceData(this.length, 0, value) }
    deleteData(offset, count) { this.replaceData(offset, count, '') }
    insertData(offset, value) { this.replaceData(offset, 0, value) }
    replaceData(offset, count, value) {
      if (offset > this.length) failure('IndexSizeError')
      this.data = this.data.slice(0, offset) + value + this.data.slice(offset + count)
    }
  }
  class Comment extends CharacterData {
    constructor(data = '') {
      super(token)
      if (data !== token) return document.createComment(data)
    }
  }
  delete Text.prototype.data
  delete Text.prototype.length
  Object.setPrototypeOf(Text.prototype, CharacterData.prototype)
  Object.setPrototypeOf(Text, CharacterData)
  define(Text.prototype, {
    splitText(offset) {
      const next = this.ownerDocument.createTextNode(this.substringData(offset, this.length))
      this.parentNode?.insertBefore(next, this.nextSibling)
      this.deleteData(offset, this.length)
      return next
    },
    get wholeText() {
      let first = this
      while (first.previousSibling?.nodeType === 3) first = first.previousSibling
      let result = ''
      for (let cursor = first; cursor?.nodeType === 3; cursor = cursor.nextSibling) result += cursor.data
      return result
    }
  })
  const implementations = new WeakMap()
  const owners = dom.implementationOwners = new WeakMap()
  const implementationBrands = brands.DOMImplementation = new WeakSet()
  class DOMImplementation {
    constructor(secret) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      implementationBrands.add(this)
    }
    createHTMLDocument(title) {
      const doc = wrap(port.inertDocument())
      dom.installDoctype(doc,'html','','')
      const html = doc.appendChild(doc.createElement('html'))
      const head = html.appendChild(doc.createElement('head'))
      if (title !== undefined) head.appendChild(doc.createElement('title')).textContent = title
      html.appendChild(doc.createElement('body'))
      return doc
    }
  }
  Object.assign(globalThis, { NodeList, HTMLCollection, CharacterData, Comment, DocumentFragment, DOMImplementation })
  for (const C of [Document, DocumentFragment, Element]) define(C.prototype, parent)
  for (const C of [Element, CharacterData]) define(C.prototype, child)
  define(Document.prototype, {
    get implementation() {
      if (!implementations.has(this)) implementations.set(this, new DOMImplementation(token))
      const implementation = implementations.get(this)
      owners.set(implementation,this)
      return implementation
    },
    createComment(value) { return dom.created(this, port.comment(value)) },
    createDocumentFragment() { return dom.created(this, port.fragment()) },
    createEvent(name) {
      const type = name.toLowerCase()
      const C = { event: Event, events: Event, htmlevents: Event, customevent: CustomEvent,
        mouseevent: MouseEvent, mouseevents: MouseEvent }[type]
      if (!C) failure('NotSupportedError', name)
      const event = new C('')
      events.get(event).uninitialized = true
      return event
    },
    adoptNode(node) {
      if (node.nodeType === 9) failure('NotSupportedError')
      if (brands.Attr.has(node)) return dom.adoptAttribute(this, node)
      port.adopt(id(this), id(node))
      return node
    },
    importNode(node, deep) {
      const copy = node.cloneNode(deep)
      return copy.ownerDocument === this ? copy : this.adoptNode(copy)
    }
  })
  dom.descendants = function descendants(root) {
    const result = []
    const stack = readChildren(root).reverse()
    while (stack.length) {
      const node = stack.pop()
      if (node.nodeType !== 1) continue
      result.push(node)
      for (const child of readChildren(node).reverse()) stack.push(child)
    }
    return result
  }
  dom.indexed = indexed
  dom.factory = function factory(handle, kind) {
    switch (kind) {
      case 1: return dom.element(handle)
      case 3: return new NativeText(token)
      case 8: return new Comment(token)
      case 9: return new Document(token)
      case 11: return new DocumentFragment(token)
      default: return new Node(token)
    }
  }
})
