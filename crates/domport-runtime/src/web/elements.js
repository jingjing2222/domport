(function installElements(port, dom) {
  'use strict'
  const { id, wrap, token, brands, define, failure, elements, descendants } = dom
  const html = 'http://www.w3.org/1999/xhtml'
  const svg = 'http://www.w3.org/2000/svg'
  const attrName = key => 'data-' + key.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase())
  const propName = key => key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
  function dataset(node) {
    return new Proxy(Object.create(null), {
      get(obj, key) { return typeof key === 'string' ? node.getAttribute(attrName(key)) ?? undefined : obj[key] },
      set(_, key, value) {
        if (/-[a-z]/.test(key)) failure('SyntaxError', key)
        node.setAttribute(attrName(key), value)
        return true
      },
      deleteProperty(_, key) { node.removeAttribute(attrName(key)); return true },
      has(_, key) { return typeof key === 'string' && node.hasAttribute(attrName(key)) },
      ownKeys() { return node.getAttributeNames().filter(name => name.startsWith('data-')).map(propName) },
      getOwnPropertyDescriptor(_, key) {
        if (this.has(_, key)) return { enumerable: true, configurable: true, writable: true, value: this.get(_, key) }
      }
    })
  }
  const spaces = /[\t\n\f\r ]+/
  const tokens = text => Array.from(new Set(text.split(spaces).filter(Boolean)))
  const tokenOwners = brands.DOMTokenList = new WeakMap()
  function valid(...items) {
    for (const item of items) {
      if (item === '') failure('SyntaxError', 'Empty token')
      if (spaces.test(item)) failure('InvalidCharacterError', item)
    }
  }
  class DOMTokenList {
    constructor(secret, element) {
      if (secret !== token) throw new TypeError('Illegal constructor')
      const proxy = dom.indexed(this, () => tokens(element.className))
      tokenOwners.set(proxy, element)
      return proxy
    }
    get value() { return tokenOwners.get(this).className }
    set value(css) { tokenOwners.get(this).className = css }
    get length() { return tokens(this.value).length }
    item(index) { return this[index] ?? null }
    contains(item) { return tokens(this.value).includes(item) }
    add(...items) {
      valid(...items)
      if (items.length || tokenOwners.get(this).hasAttribute('class')) this.value = [...new Set([...this, ...items])].join(' ')
    }
    remove(...items) {
      valid(...items)
      if (tokenOwners.get(this).hasAttribute('class')) this.value = [...this].filter(item => !items.includes(item)).join(' ')
    }
    toggle(item, force) {
      valid(item)
      const present = this.contains(item)
      if (force === present) return present
      if (present) this.remove(item)
      else this.add(item)
      return !present
    }
    replace(item, replacement) {
      valid(item, replacement)
      if (!this.contains(item)) return false
      this.value = [...new Set([...this].map(t => t === item ? replacement : t))].join(' ')
      return true
    }
    toString() { return this.value }
    [Symbol.iterator]() { return tokens(this.value).values() }
    entries() { return tokens(this.value).entries() }
    values() { return this[Symbol.iterator]() }
    keys() { return tokens(this.value).keys() }
    forEach(fn, self) { tokens(this.value).forEach((item, i) => fn.call(self, item, i, this)) }
  }

  const names = new WeakMap()
  dom.attributes = node => port.attributeList ? port.attributeList(id(node))
    : node.getAttributeNames().map(name => ['', name, name, node.getAttribute(name)])
  const template = new WeakMap()
  const nameInfo = dom.nameInfo = (ns, raw) => {
    const colon = raw.indexOf(':')
    const prefix = colon < 0 ? null : raw.slice(0,colon)
    const name = raw.slice(colon+1)
    const xml = 'http://www.w3.org/XML/1998/namespace'
    const xmlns = 'http://www.w3.org/2000/xmlns/'
    if (!/^[A-Za-z_:\u0080-\uffff]/.test(name) || prefix === '' || /[\t\n\f\r >\/\0]/.test(raw)) failure('InvalidCharacterError', raw)
    if ((prefix && !ns) || (prefix === 'xml' && ns !== xml) ||
        ((prefix === 'xmlns' || raw === 'xmlns') !== (ns === xmlns))) failure('NamespaceError', raw)
    return { prefix, name, ns: ns || null }
  }
  class SVGElement extends Element {}
  class HTMLSpanElement extends HTMLElement {}
  class HTMLUnknownElement extends HTMLElement {}
  class HTMLAnchorElement extends HTMLElement {
    get text() { return this.textContent }
    set text(value) { this.textContent = String(value) }
  }
  class HTMLAreaElement extends HTMLElement {}
  define(Node.prototype, {
    get baseURI() {
      if (this.nodeType !== 9) return this.ownerDocument.baseURI
      const fallback = this.URL || 'about:blank'
      const base = this.querySelector('base[href]')?.getAttribute('href')
      return base == null ? fallback : port.hyperlink(fallback, base, 'href', null) ?? fallback
    }
  })
  for (const C of [HTMLAnchorElement, HTMLAreaElement]) {
    define(C.prototype, {
      get href() {
        const raw = this.getAttribute('href')
        return raw === null ? '' : port.hyperlink(this.baseURI, raw, 'href', null) ?? raw
      },
      set href(value) { this.setAttribute('href', value) },
      toString() { return this.href }
    })
    for (const key of ['origin','protocol','host','hostname','port','username','password','pathname','search','hash']) {
      Object.defineProperty(C.prototype, key, {
        configurable: true, enumerable: true,
        get() {
          const raw = this.getAttribute('href')
          const fallback = key === 'protocol' ? ':' : ''
          return raw === null ? fallback : port.hyperlink(this.baseURI, raw, key, null) ?? fallback
        },
        set: key === 'origin' ? undefined : function (value) {
          const raw = this.getAttribute('href')
          if (raw === null) return
          const updated = port.hyperlink(this.baseURI, raw, key, String(value))
          if (updated !== undefined && updated !== null) this.setAttribute('href', updated)
        }
      })
    }
  }
  class HTMLTemplateElement extends HTMLElement {
    get content() {
      if (!template.has(this)) template.set(this, wrap(port.template(id(this))) ?? document.createDocumentFragment())
      return template.get(this)
    }
  }
  class HTMLInputElement extends HTMLElement {
    get value() { return this._value ?? this.getAttribute('value') ?? '' }
    set value(v) { this._value = String(v ?? '') }
    get checked() { return port.checked?.(id(this)) ?? this._checked ?? this.hasAttribute('checked') }
    set checked(v) { if (port.setChecked) port.setChecked(id(this), !!v); else this._checked = !!v }
    get defaultValue() { return this.getAttribute('value') ?? '' }
    set defaultValue(v) { this.setAttribute('value', v) }
    get indeterminate() { return port.indeterminate?.(id(this)) ?? this._indeterminate ?? false }
    set indeterminate(v) {
      if (port.setIndeterminate) port.setIndeterminate(id(this), !!v)
      else this._indeterminate = !!v
    }
    get defaultChecked() { return this.hasAttribute('checked') }
    set defaultChecked(v) { this.toggleAttribute('checked', !!v) }
    setSelectionRange(start, end, direction = 'none') {
      this.selectionEnd = Math.min(this.value.length, end >>> 0)
      this.selectionStart = Math.min(this.selectionEnd, start >>> 0)
      this.selectionDirection = direction
    }
    select() { this.setSelectionRange(0, this.value.length) }
  }
  const childText = node => node ? Array.from(node.childNodes).filter(n=>n.nodeType===3).map(n=>n.data).join('') : ''
  class HTMLTextAreaElement extends HTMLInputElement {
    get defaultValue() { return childText(this) }
    set defaultValue(v) { this.textContent = v }
    get value() { return this._value ?? this.defaultValue }
    set value(v) { this._value = String(v ?? '') }
  }
  class HTMLButtonElement extends HTMLElement {}
  class HTMLIFrameElement extends HTMLElement {}
  class HTMLFormElement extends HTMLElement {
    get elements() {
      return elements(() => descendants(this.getRootNode()).filter(e =>
        /^(input|button|textarea|select)$/.test(e.localName) && e.form === this &&
        !(e.localName === 'input' && e.type.toLowerCase() === 'image')))
    }
  }
  class HTMLSelectElement extends HTMLElement {
    get options() {
      return elements(() => Array.from(this.children).flatMap(n => n.localName === 'option' ? [n]
        : n.localName === 'optgroup' ? Array.from(n.children).filter(o => o.localName === 'option') : []))
    }
    get selectedOptions() { return elements(() => [...this.options].filter(o => o.selected)) }
    get size() { const size = parseInt(this.getAttribute('size'), 10); return size > 0 ? size : 0 }
    set size(v) { this.setAttribute('size', Number(v) >>> 0) }
    get selectedIndex() { return [...this.options].findIndex(option => option.selected) }
    set selectedIndex(i) {
      if (port.selectIndex) port.selectIndex(id(this), Number(i) | 0)
      else Array.from(this.options).forEach((option, index) => { option.selected = index === +i })
    }
    get value() { return this.options[this.selectedIndex]?.value ?? '' }
    set value(v) { this.selectedIndex = [...this.options].findIndex(o => o.value === String(v)) }
  }
  class HTMLOptionElement extends HTMLElement {
    get defaultSelected() { return this.hasAttribute('selected') }
    set defaultSelected(v) { this.toggleAttribute('selected', !!v) }
    get selected() { return port.checked?.(id(this)) ?? this._selected ?? this.defaultSelected }
    set selected(v) { if (port.setChecked) port.setChecked(id(this), !!v); else this._selected = !!v }
    get value() { return this.getAttribute('value') ?? this.textContent }
    set value(v) { this.setAttribute('value', v) }
  }
  for (const C of [HTMLInputElement, HTMLSelectElement, HTMLButtonElement]) {
    define(C.prototype, {get form() {
      const owner = port.formOwner(id(this))
      return owner == null ? null : wrap(owner)
    }})
  }
  const specialized = new Map([
    ['a', HTMLAnchorElement], ['area', HTMLAreaElement],
    ['template', HTMLTemplateElement], ['input', HTMLInputElement], ['textarea', HTMLTextAreaElement],
    ['button', HTMLButtonElement], ['iframe', HTMLIFrameElement], ['form', HTMLFormElement],
    ['select', HTMLSelectElement], ['option', HTMLOptionElement]
  ])
  specialized.set('span', HTMLSpanElement)
  dom.specialize = (name, constructor) => specialized.set(name, constructor)
  Object.assign(globalThis, { SVGElement, DOMTokenList, HTMLUnknownElement })
  for (const C of specialized.values()) globalThis[C.name] = C
  const explicit = new Map()
  dom.element = handle => {
    const info = explicit.get(handle) ?? { name: port.name(handle), ns: port.namespace?.(handle) ?? html, prefix: null }
    explicit.delete(handle)
    const C = info.ns === svg ? SVGElement : info.ns === html ? specialized.get(info.name) ?? (/[A-Z]/.test(info.name) ? HTMLUnknownElement : HTMLElement) : Element
    const node = new C(token)
    names.set(node, info)
    return node
  }
  const find = {
    getElementsByTagName(name) {
      return elements(() => descendants(this).filter(node => name === '*' ||
        node.localName === (node.namespaceURI === html ? name.toLowerCase() : name)))
    },
    getElementsByClassName(value) {
      const words = tokens(value)
      return elements(() => words.length ? descendants(this).filter(node => words.every(word => node.classList.contains(word))) : [])
    }
  }
  for (const C of [Document, Element]) define(C.prototype, find)
  let active = null
  define(Document.prototype, {
    get URL() { return 'about:blank' },
    get documentURI() { return this.URL },
    get activeElement() { return active?.ownerDocument === this && active.isConnected ? active : this.body ?? this.documentElement },
    createElement(name) {
      if (!arguments.length) throw new TypeError('Tag name required')
      const type = this.contentType ?? 'text/html'
      name = String(name)
      if (type === 'text/html') return dom.created(this,port.create(name))
      const ns = type === 'application/xhtml+xml' ? html : null
      const handle = port.createNS(ns ?? '',name)
      explicit.set(handle, {name,ns,prefix:null})
      return dom.created(this,handle)
    },
    createElementNS(namespace, qualifiedName) {
      const info = nameInfo(namespace, qualifiedName)
      const handle = port.createNS ? port.createNS(info.ns ?? '', info.name) : port.create(info.name)
      explicit.set(handle, info)
      return dom.created(this, handle)
    },
    getElementsByName(name) { return dom.list(() => descendants(this).filter(n => n.getAttribute('name') === String(name))) },
    get scripts() { return this.getElementsByTagName('script') },
    get forms() { return this.getElementsByTagName('form') },
    get images() { return this.getElementsByTagName('img') },
    get title() { return childText(this.head?.querySelector('title')).replace(/[\t\n\f\r ]+/g,' ').replace(/^ | $/g,'') },
    set title(v) {
      if (!this.head) return
      const title = this.head.querySelector('title') ?? this.head.appendChild(this.createElement('title'))
      title.textContent = v
    },
    get compatMode() { return 'CSS1Compat' },
    get visibilityState() { return 'visible' },
    get hidden() { return false },
    get scrollingElement() { return this.documentElement },
    hasFocus() { return this === document && !!this.activeElement }
  })

  const voids = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
  const rawText = new Set('script style xmp iframe noembed noframes plaintext'.split(' '))
  const escape = text => text.replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;')
  function serialize(n) {
    if (n.nodeType === 8) return '<!--' + n.data + '-->'
    if (n.nodeType === 3) return rawText.has(n.parentNode?.localName) ? n.data : escape(n.data).replace(/</g, '&lt;').replace(/>/g, '&gt;')
    let result = '<' + n.localName
    for (const [ns, local, qualified, value] of dom.attributes(n)) {
      const key = ns === 'http://www.w3.org/1999/xlink' ? 'xlink:' + local
        : ns === 'http://www.w3.org/XML/1998/namespace' ? 'xml:' + local
        : ns === 'http://www.w3.org/2000/xmlns/' ? (local === 'xmlns' ? local : 'xmlns:' + local)
        : qualified
      result += ' ' + key + '="' + escape(value).replace(/"/g, '&quot;') + '"'
    }
    result += '>'
    if (n.namespaceURI !== html || !voids.has(n.localName)) result += n.innerHTML + '</' + n.localName + '>'
    return result
  }
  const parse = (context, markup) => {
    const { ns, name } = names.get(context)
    return wrap(port.parse(id(context), markup, ns ?? '', name))
  }
  const context = parent => parent.nodeType === 1 ? parent : document.createElement('body')
  define(Element.prototype, {
    get namespaceURI() { return names.get(this).ns },
    get localName() { return names.get(this).name },
    get prefix() { return names.get(this).prefix },
    get classList() { return new DOMTokenList(token, this) },
    get innerHTML() { return Array.from((this.content ?? this).childNodes, serialize).join('') },
    set innerHTML(text) { (this.content ?? this).replaceChildren(parse(this, text)) },
    get outerHTML() { return serialize(this) },
    set outerHTML(text) {
      const parent = this.parentNode
      if (!parent) return
      if (parent.nodeType === 9) failure('NoModificationAllowedError')
      parent.replaceChild(parse(context(parent), text), this)
    },
    insertAdjacentHTML(position, text) {
      const where = position.toLowerCase()
      if (where === 'afterbegin') this.prepend(parse(this, text))
      else if (where === 'beforeend') this.append(parse(this, text))
      else if (where === 'beforebegin' || where === 'afterend') {
        if (!this.parentNode || this.parentNode.nodeType === 9) failure('NoModificationAllowedError')
        const fragment = parse(context(this.parentNode), text)
        if (where === 'afterend') this.after(fragment)
        else this.before(fragment)
      } else failure('SyntaxError', position)
    },
    hasAttributes() { return this.getAttributeNames().length > 0 },
    toggleAttribute(name, force) {
      const present = this.hasAttribute(name)
      if (present === force) return present
      if (present) this.removeAttribute(name)
      else this.setAttribute(name, '')
      return !present
    },
    getAttributeNS(ns, name) {
      if (!port.attributeNS) return ns ? null : this.getAttribute(name)
      return port.attributeNS(id(this), ns ?? '', name) ?? null
    },
    hasAttributeNS(ns, name) { return this.getAttributeNS(ns, name) !== null },
    setAttributeNS(ns, name, value) {
      const info = nameInfo(ns, name)
      if (port.setAttributeNS) port.setAttributeNS(id(this), info.ns ?? '', name, value)
      else if (!ns) this.setAttribute(name, value)
      else failure('NotSupportedError')
    },
    removeAttributeNS(ns, name) {
      if (port.setAttributeNS) port.setAttributeNS(id(this), ns ?? '', name, null)
      else if (!ns) this.removeAttribute(name)
    },
    matches(selector) { return port.matches(id(this), selector) },
    closest(selector) { return wrap(port.closest(id(this), selector)) }
  })
  define(HTMLElement.prototype, {
    get dataset() { return dataset(this) },
    focus() {
      if (active === this || !this.isConnected || port.matches(id(this), ':disabled')) return
      active?.blur()
      active = this
      port.focus?.(id(this), true)
      dom.editorFocus?.(this, true)
      this.dispatchEvent(new Event('focus'))
      this.dispatchEvent(new Event('focusin', { bubbles: true }))
    },
    blur() {
      if (active !== this) return
      active = null
      port.focus?.(id(this), false)
      dom.editorFocus?.(this, false)
      this.dispatchEvent(new Event('blur'))
      this.dispatchEvent(new Event('focusout', { bubbles: true }))
    },
    get innerText() { return this.textContent },
    set innerText(value) { this.textContent = value }
  })
  for (const property of ['title','name','type','lang','dir','href','src','target','placeholder','role','htmlFor','accessKey']) {
    const attr = property === 'htmlFor' ? 'for' : property.toLowerCase()
    Object.defineProperty(HTMLElement.prototype, property, {
      configurable: true, enumerable: true, get() { return this.getAttribute(attr) ?? '' },
      set(v) { this.setAttribute(attr, v) }
    })
  }
  for (const property of ['hidden','autofocus','disabled','required','multiple','readOnly']) {
    Object.defineProperty(HTMLElement.prototype, property, {
      configurable: true, enumerable: true, get() { return this.hasAttribute(property) },
      set(v) { this.toggleAttribute(property, !!v) }
    })
  }
})
