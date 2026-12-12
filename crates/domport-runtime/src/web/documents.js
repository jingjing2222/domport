(function documents(port, dom) {
  'use strict'
  const {define,token,wrap,id,failure} = dom
  const html = 'http://www.w3.org/1999/xhtml'
  const svg = 'http://www.w3.org/2000/svg'
  const types = new WeakMap()
  const data = new WeakMap()
  const frames = new WeakMap(), owners = new WeakMap()
  const shadows = new WeakMap(), roots = new WeakMap()
  const requireOwner = impl => {
    const doc = dom.implementationOwners.get(impl)
    if (!doc) throw new TypeError('Invalid DOMImplementation receiver')
    return doc
  }
  for (const [key,n] of [['CDATA_SECTION_NODE',4],['PROCESSING_INSTRUCTION_NODE',7],['DOCUMENT_TYPE_NODE',10]]) {
    for (const target of [Node,Node.prototype]) Object.defineProperty(target,key,{value:n})
  }
  class DocumentType extends Node {
    get name() { return data.get(this).name }
    get publicId() { return data.get(this).publicId }
    get systemId() { return data.get(this).systemId }
    get nodeType() { return 10 }
    get nodeName() { return this.name }
    get nodeValue() { return null }
    set nodeValue(_) {}
    get textContent() { return null }
    set textContent(_) {}
  }
  class ProcessingInstruction extends CharacterData {
    get target() { return data.get(this).target }
    get nodeType() { return 7 }
    get nodeName() { return this.target }
  }
  class CDATASection extends Text {
    constructor(secret) {
      if (secret!==token) throw new TypeError('Illegal constructor')
      super(token)
    }
    get nodeType() { return 4 }
    get nodeName() { return '#cdata-section' }
  }
  class XMLDocument extends Document {
    constructor(secret) {
      if (secret!==token) throw new TypeError('Illegal constructor')
      super(token)
    }
  }
  class ShadowRoot extends DocumentFragment {
    constructor(secret) {
      if (secret!==token) throw new TypeError('Illegal constructor')
      super(token)
    }
    get host() { return shadows.get(this).host }
    get mode() { return shadows.get(this).mode }
    get delegatesFocus() { return shadows.get(this).delegatesFocus }
    get isConnected() { return this.host.isConnected }
    cloneNode() { failure('NotSupportedError') }
  }
  Object.assign(globalThis,{DocumentType,ProcessingInstruction,CDATASection,XMLDocument,ShadowRoot})
  dom.newDocument = type => {
    const doc = wrap(port.inertDocument())
    types.set(doc,type)
    if (type !== 'text/html') Object.setPrototypeOf(doc,XMLDocument.prototype)
    return doc
  }
  // The native text and non-rendering character-data slots retain identity,
  // detached ownership, mutation records and quotas for these DOM subtypes.
  function specialize(owner,handle,prototype,info) {
    const node = dom.created(owner,handle)
    Object.setPrototypeOf(node,prototype)
    data.set(node,info)
    return node
  }
  function doctype(owner,name,publicId,systemId) {
    if (!name || /[\t\n\f\r >\0]/.test(name)) failure('InvalidCharacterError',name)
    return specialize(owner,port.comment(''),DocumentType.prototype,{name,publicId,systemId})
  }
  define(DOMImplementation.prototype,{
    createDocumentType(name,publicId,systemId) {
      if (arguments.length<3) throw new TypeError('DocumentType arguments required')
      return doctype(requireOwner(this),String(name),String(publicId),String(systemId))
    },
    createDocument(namespace,qualifiedName,kind=null) {
      requireOwner(this)
      if (arguments.length<2) throw new TypeError('Expected namespace and qualified name')
      if (kind!==null && !(kind instanceof DocumentType)) throw new TypeError('Expected DocumentType')
      namespace = namespace==null?null:String(namespace)
      const doc = dom.newDocument(namespace===html?'application/xhtml+xml':
        namespace===svg?'image/svg+xml':'application/xml')
      const element = qualifiedName==null || String(qualifiedName)==='' ? null :
        doc.createElementNS(namespace,String(qualifiedName))
      if (kind) doc.appendChild(kind)
      if (element) doc.appendChild(element)
      return doc
    }
  })
  const known = new WeakSet()
  dom.installDoctype = (doc,name,publicId='',systemId='') => {
    known.add(doc)
    return doc.insertBefore(doctype(doc,name,publicId,systemId),doc.firstChild)
  }
  define(Document.prototype,{
    get defaultView() {
      if (this===document) return globalThis
      const frame = owners.get(this)
      return frame && frames.get(frame)===this ? frame.contentWindow : null
    },
    get contentType() { return types.get(this) ?? 'text/html' },
    get doctype() {
      if (this===document && !known.has(this)) {
        const declaration = port.parserDoctype?.()
        if (declaration) dom.installDoctype(this,...declaration)
      }
      return Array.from(this.childNodes).find(n=>n.nodeType===10) ?? null
    },
    createProcessingInstruction(target,value) {
      if (arguments.length<2) throw new TypeError('Expected a target and data')
      target=String(target); value=String(value)
      if (!target || /[\t\n\f\r ?>\/\0]/.test(target) || value.includes('?>')) failure('InvalidCharacterError')
      return specialize(this,port.comment(value),ProcessingInstruction.prototype,{target})
    },
    createCDATASection(value) {
      if (this.contentType==='text/html') failure('NotSupportedError')
      value=String(value)
      if (value.includes(']]>')) failure('InvalidCharacterError')
      return specialize(this,port.text(value),CDATASection.prototype,{})
    }
  })
  const oldInsert = Node.prototype.insertBefore
  const oldReplace = Node.prototype.replaceChild
  function check(parent,node,before,replace) {
    if (![1,9,11].includes(parent.nodeType)) failure('HierarchyRequestError')
    let root = parent
    while (root) {
      if (node === root) failure('HierarchyRequestError')
      root = root.parentNode ?? shadows.get(root)?.host
    }
    if (before && before.parentNode!==parent) failure('NotFoundError')
    if (node.nodeType===10 && parent.nodeType!==9) failure('HierarchyRequestError')
    if (parent.nodeType!==9) return
    const children = Array.from(parent.childNodes)
    const old = children.indexOf(node)
    if (old>=0 && before===node && !replace) return
    if (old>=0) children.splice(old,1)
    const at = before ? children.indexOf(before) : children.length
    const items = node.nodeType===11 ? Array.from(node.childNodes) : [node]
    children.splice(at,replace?1:0,...items)
    let element = false, doctype = false
    for (const item of children) {
      switch (item.nodeType) {
        case 1: if (element) failure('HierarchyRequestError')
          element = true; break
        case 10: if (element || doctype) failure('HierarchyRequestError')
          doctype = true; break
        case 7: case 8: break
        default: failure('HierarchyRequestError')
      }
    }
  }
  define(Node.prototype,{
    insertBefore(node,before) {
      check(this,node,before,false)
      return oldInsert.call(this,node,before)
    },
    replaceChild(node,child) {
      check(this,node,child,true)
      return oldReplace.call(this,node,child)
    }
  })
  define(Element.prototype,{
    attachShadow(init) {
      if (!['open','closed'].includes(init?.mode)) throw new TypeError('Invalid shadow mode')
      if (roots.has(this) || this.namespaceURI!==html || (!this.localName.includes('-') &&
          !/^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(this.localName))) {
        failure('NotSupportedError')
      }
      const root = this.ownerDocument.createDocumentFragment()
      Object.setPrototypeOf(root,ShadowRoot.prototype)
      shadows.set(root,{host:this,mode:init.mode,delegatesFocus:!!init.delegatesFocus})
      roots.set(this,root)
      return root
    },
    get shadowRoot() {
      const root = roots.get(this)
      return root?.mode==='open' ? root : null
    }
  })
  dom.extendComposedPath = chain => {
    while (shadows.has(chain.at(-1))) {
      const host = shadows.get(chain.at(-1)).host
      for (let node=host;node;node=node.parentNode) chain.push(node)
    }
  }
  function xmlDocument(doc,source) {
    const parsed = port.parseXML(String(source))
    if (parsed==null) {
      doc.appendChild(doc.createElementNS('http://www.mozilla.org/newlayout/xml/parsererror.xml','parsererror'))
      return
    }
    const stack = [doc]
    for (const [kind,depth,one,two,three] of JSON.parse(parsed)) {
      const parent = stack[depth]
      switch (kind) {
        case 10: dom.installDoctype(doc,one); break
        case 1: stack[depth+1]=parent.appendChild(doc.createElementNS(one,two)); break
        case 2: stack[depth+1].setAttributeNS(one,two,three); break
        case 3: parent.appendChild(doc.createTextNode(one)); break
        case 7: parent.appendChild(doc.createProcessingInstruction(one,two)); break
        case 8: parent.appendChild(doc.createComment(one)); break
      }
    }
  }
  class DOMParser {
    parseFromString(source,type) {
      type=String(type)
      if (!['text/xml','application/xml','application/xhtml+xml','image/svg+xml','text/html'].includes(type)) {
        throw new TypeError('Unsupported parser content type')
      }
      const doc=dom.newDocument(type)
      if (type==='text/html') dom.parseHTMLDocument(doc,String(source),document.URL)
      else xmlDocument(doc,String(source))
      return doc
    }
  }
  globalThis.DOMParser=DOMParser
  dom.retireFrame = frame => {
    if (frames.get(frame)) owners.delete(frames.get(frame))
    frames.set(frame,null)
  }
  dom.installFrame = (frame,url,type,source) => {
    dom.retireFrame(frame)
    if (!frame.isConnected) return null
    // The loader performs response, sandbox and origin checks before handing
    // data to this hook. No request is ever issued from the parent JS realm.
    const doc = dom.newDocument(type)
    Object.defineProperties(doc,{URL:{value:url},documentURI:{value:url},baseURI:{value:url}})
    if (type==='text/html') {
      if (source) dom.parseHTMLDocument(doc,source,url)
      else {
        const root = doc.appendChild(doc.createElement('html'))
        root.append(doc.createElement('head'),doc.createElement('body'))
      }
    } else xmlDocument(doc,source)
    frames.set(frame,doc)
    owners.set(doc,frame)
    dom.attachFrame?.(doc,frame)
    return doc
  }
  dom.frameDocument = frame => {
    if (!frame?.isConnected) return null
    if (frames.has(frame)) return frames.get(frame)
    const source = (frame.getAttribute('src') ?? '').trim()
    if (source && source!=='about:blank') return null
    if (frame.hasAttribute('sandbox') &&
        !frame.getAttribute('sandbox').split(/\s+/).includes('allow-same-origin')) return null
    return dom.installFrame(frame,'about:blank','text/html','')
  }
})
