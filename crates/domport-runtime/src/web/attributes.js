(function installAttributes(port, dom) {
  'use strict'
  const { brands, token, define, failure, id, list } = dom
  const maps = brands.NamedNodeMap = new WeakMap()
  const attributes = brands.Attr = new WeakMap()
  const perElement = new WeakMap()
  const html = 'http://www.w3.org/1999/xhtml'
  const lower = name => name.replace(/[A-Z]/g, ch => ch.toLowerCase())
  const key = (ns, local) => (ns || '') + '\0' + local
  function snapshot(attr) {
    const state = attributes.get(attr)
    if (state.owner) {
      const value = state.owner.getAttributeNS(state.ns, state.local)
      state.doc = state.owner.ownerDocument
      if (value != null) state.value = value
      else {
        perElement.get(state.owner).entries.delete(key(state.ns, state.local))
        state.owner = null
      }
    }
    return state
  }
  function write(element, state, value) {
    if (port.setAttributeNS) port.setAttributeNS(id(element), state.ns ?? '', state.name, value)
    else element.setAttributeNS(state.ns, state.name, value)
  }
  class Attr extends Node {
    constructor(secret, doc, ns, local, name, value, owner = null) {
      super(secret)
      attributes.set(this, { doc, ns: ns || null, local, name, owner, value, children: list(() => []) })
    }
    get nodeType() { return 2 }
    get nodeName() { return this.name }
    get namespaceURI() { return attributes.get(this).ns }
    get localName() { return attributes.get(this).local }
    get name() { return attributes.get(this).name }
    get prefix() { return this.localName === this.name ? null : this.name.slice(0, -this.localName.length - 1) }
    get specified() { return true }
    get ownerElement() { return snapshot(this).owner }
    get ownerDocument() { return snapshot(this).doc }
    get parentNode() { return null }
    get childNodes() { return attributes.get(this).children }
    get value() { return snapshot(this).value }
    set value(value) {
      const state = snapshot(this)
      if (state.owner) write(state.owner, state, value)
      state.value = value
    }
    get nodeValue() { return this.value }
    set nodeValue(value) { this.value = value ?? '' }
    get textContent() { return this.value }
    set textContent(value) { this.value = value ?? '' }
    cloneNode() { return new Attr(token, this.ownerDocument, this.namespaceURI, this.localName, this.name, this.value) }
    isEqualNode(other) {
      return attributes.has(other) && this.namespaceURI === other.namespaceURI &&
        this.localName === other.localName && this.value === other.value
    }
  }
  function read(element) {
    const entries = perElement.get(element).entries
    const rows = dom.attributes(element)
    return rows.map(([ns, local, name, value]) => {
      const k = key(ns, local)
      let attr = entries.get(k)
      if (!attr) {
        attr = new Attr(token, element.ownerDocument, ns, local, name, value, element)
        entries.set(k, attr)
      } else Object.assign(attributes.get(attr), { name, value })
      return attr
    })
  }
  function requireAttribute(attr) {
    if (!attr) failure('NotFoundError', 'Attribute is absent')
    return attr
  }
  function set(element, attr) {
    const state = snapshot(attr)
    if (state.owner && state.owner !== element) failure('InUseAttributeError', 'Attribute already in use')
    const old = element.getAttributeNodeNS(state.ns, state.local)
    if (old === attr) return old
    write(element, state, state.value)
    if (old) attributes.get(old).owner = null
    state.owner = element
    state.doc = element.ownerDocument
    perElement.get(element).entries.set(key(state.ns, state.local), attr)
    return old
  }
  class NamedNodeMap {
    constructor(secret, element) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      const result = dom.indexed(this, () => read(element), 'attributes')
      maps.set(result, element)
      return result
    }
    get length() { return dom.attributes(maps.get(this)).length }
    item(i) { return this[i] ?? null }
    getNamedItem(name) {
      const element = maps.get(this)
      if (element.namespaceURI === html) name = lower(name)
      return read(element).find(attr => attr.name === name) ?? null
    }
    getNamedItemNS(ns, local) {
      return read(maps.get(this)).find(attr => attr.namespaceURI === (ns || null) && attr.localName === local) ?? null
    }
    setNamedItem(attr) { return set(maps.get(this), attr) }
    setNamedItemNS(attr) { return set(maps.get(this), attr) }
    removeNamedItem(name) { return maps.get(this).removeAttributeNode(requireAttribute(this.getNamedItem(name))) }
    removeNamedItemNS(ns, local) { return maps.get(this).removeAttributeNode(requireAttribute(this.getNamedItemNS(ns, local))) }
    [Symbol.iterator]() { return Array.prototype.values.call(this) }
  }
  const insert = Node.prototype.insertBefore
  const detach = Node.prototype.removeChild
  define(Node.prototype, {
    insertBefore(child, before) {
      if (attributes.has(this) || attributes.has(child)) failure('HierarchyRequestError', 'Attribute node')
      if (attributes.has(before)) failure('NotFoundError', 'Attribute is not a child')
      return insert.call(this, child, before)
    },
    removeChild(child) {
      if (attributes.has(this) || attributes.has(child)) failure('NotFoundError', 'Attribute is not a child')
      return detach.call(this, child)
    }
  })
  const remove = Element.prototype.removeAttribute
  const removeNS = Element.prototype.removeAttributeNS
  define(Element.prototype, {
    get attributes() {
      if (!perElement.has(this)) perElement.set(this, { list: new NamedNodeMap(token, this), entries: new Map() })
      return perElement.get(this).list
    },
    getAttributeNode(name) { return this.attributes.getNamedItem(name) },
    getAttributeNodeNS(ns, local) { return this.attributes.getNamedItemNS(ns, local) },
    setAttributeNode(attr) { return set(this, attr) },
    setAttributeNodeNS(attr) { return set(this, attr) },
    removeAttributeNode(attr) {
      if (attr.ownerElement !== this) failure('NotFoundError', 'Attribute is absent')
      this.removeAttributeNS(attr.namespaceURI, attr.localName)
      return attr
    },
    removeAttribute(name) {
      const attr = perElement.has(this) && this.getAttributeNode(name)
      remove.call(this, name)
      if (attr) snapshot(attr)
    },
    removeAttributeNS(ns, local) {
      const attr = perElement.has(this) && this.getAttributeNodeNS(ns, local)
      removeNS.call(this, ns, local)
      if (attr) snapshot(attr)
    }
  })
  define(Document.prototype, {
    createAttribute(name) {
      if (!name || /[\s<>/=\0]/.test(name)) failure('InvalidCharacterError', name)
      name = lower(name)
      return new Attr(token, this, null, name, name, '')
    },
    createAttributeNS(ns, name) {
      const parts = dom.nameInfo(ns, name)
      return new Attr(token, this, parts.ns, parts.name, name, '')
    }
  })
  dom.adoptAttribute = (doc, attr) => {
    const state = snapshot(attr)
    state.owner?.removeAttributeNode(attr)
    state.doc = doc
    return attr
  }
  Object.assign(globalThis, { Attr, NamedNodeMap })
})
