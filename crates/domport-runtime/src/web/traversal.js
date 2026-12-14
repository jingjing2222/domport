(function installTraversal(port, dom) {
  'use strict'
  const { brands, token, define, failure } = dom
  const state = brands.TreeWalker = new WeakMap()
  const ACCEPT = 1, REJECT = 2, SKIP = 3
  const constants = { FILTER_ACCEPT: ACCEPT, FILTER_REJECT: REJECT, FILTER_SKIP: SKIP, SHOW_ALL: 0xffffffff }
  const kinds = ['ELEMENT', 'ATTRIBUTE', 'TEXT', 'CDATA_SECTION', 'ENTITY_REFERENCE', 'ENTITY',
    'PROCESSING_INSTRUCTION', 'COMMENT', 'DOCUMENT', 'DOCUMENT_TYPE', 'DOCUMENT_FRAGMENT', 'NOTATION']
  for (let i = 0; i < kinds.length; i++) constants['SHOW_' + kinds[i]] = 1 << i
  const NodeFilter = {}
  for (const [key, value] of Object.entries(constants)) {
    Object.defineProperty(NodeFilter, key, { enumerable: true, value })
  }
  Object.defineProperty(NodeFilter, Symbol.toStringTag, { configurable: true, value: 'NodeFilter' })

  function filter(s, node) {
    if (s.active) failure('InvalidStateError', 'Cannot reenter a node filter')
    if (!(s.mask & (1 << (node.nodeType - 1)))) return SKIP
    if (s.filter === null) return ACCEPT
    s.active = true
    try {
      const f = s.filter
      const result = typeof f === 'function' ? f(node) : f.acceptNode(node)
      return (+result) & 65535
    } finally {
      s.active = false
    }
  }
  // A skipped node exposes its descendants. A rejected node hides its entire
  // subtree. Read each edge as it is visited, including after a user callback.
  function child(s, edge, sibling) {
    const start = s.current
    let node = start[edge]
    while (node) {
      const status = filter(s, node)
      if (status === ACCEPT) return s.current = node
      if (status === SKIP && node[edge]) {
        node = node[edge]
        continue
      }
      while (!node[sibling]) {
        node = node.parentNode
        if (!node || node === s.root || node === start) return null
      }
      node = node[sibling]
    }
    return null
  }
  function adjacent(s, edge, sibling) {
    let node = s.current
    if (node === s.root) return null
    while (node) {
      let next = node[sibling]
      while (next) {
        node = next
        const status = filter(s, node)
        if (status === ACCEPT) return s.current = node
        next = status !== REJECT && node[edge] || node[sibling]
      }
      node = node.parentNode
      if (!node || node === s.root || filter(s, node) === ACCEPT) return null
    }
    return null
  }
  class TreeWalker {
    constructor(secret, root, mask, filter) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      state.set(this, { root, current: root, mask, filter, active: false })
    }
    get root() { return state.get(this).root }
    get currentNode() { return state.get(this).current }
    set currentNode(node) { state.get(this).current = node }
    get whatToShow() { return state.get(this).mask }
    get filter() { return state.get(this).filter }
    firstChild() { return child(state.get(this), 'firstChild', 'nextSibling') }
    lastChild() { return child(state.get(this), 'lastChild', 'previousSibling') }
    nextSibling() { return adjacent(state.get(this), 'firstChild', 'nextSibling') }
    previousSibling() { return adjacent(state.get(this), 'lastChild', 'previousSibling') }
    parentNode() {
      const s = state.get(this)
      let node = s.current
      while (node && node !== s.root) {
        node = node.parentNode
        if (node && filter(s, node) === ACCEPT) return s.current = node
      }
      return null
    }
    nextNode() {
      const s = state.get(this)
      let node = s.current, status = ACCEPT
      for (;;) {
        while (status !== REJECT && node.firstChild) {
          node = node.firstChild
          status = filter(s, node)
          if (status === ACCEPT) return s.current = node
        }
        while (node && node !== s.root && !node.nextSibling) node = node.parentNode
        if (!node || node === s.root) return null
        node = node.nextSibling
        status = filter(s, node)
        if (status === ACCEPT) return s.current = node
      }
    }
    previousNode() {
      const s = state.get(this)
      let node = s.current
      while (node && node !== s.root) {
        while (node.previousSibling) {
          node = node.previousSibling
          let status = filter(s, node)
          while (status !== REJECT && node.lastChild) {
            node = node.lastChild
            status = filter(s, node)
          }
          if (status === ACCEPT) return s.current = node
        }
        node = node.parentNode
        if (node && filter(s, node) === ACCEPT) return s.current = node
      }
      return null
    }
  }
  define(Document.prototype, {
    createTreeWalker(root, whatToShow, filter) { return new TreeWalker(token, root, whatToShow, filter) }
  })
  Object.assign(globalThis, { TreeWalker, NodeFilter })
})
