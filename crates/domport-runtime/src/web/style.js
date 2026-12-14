(function installStyle(port, dom) {
  'use strict'
  const { id, token, define, brands, failure } = dom
  const rects = brands.DOMRect = new WeakMap()
  class DOMRect {
    constructor(x = 0, y = 0, width = 0, height = 0) {
      rects.set(this, { x, y, width, height })
    }
    get left() { return Math.min(this.x, this.x + this.width) }
    get right() { return Math.max(this.x, this.x + this.width) }
    get top() { return Math.min(this.y, this.y + this.height) }
    get bottom() { return Math.max(this.y, this.y + this.height) }
    toJSON() {
      const { x,y,width,height,left,right,top,bottom } = this
      return { x,y,width,height,left,right,top,bottom }
    }
    static fromRect(r = {}) { return new globalThis.DOMRect(r.x, r.y, r.width, r.height) }
  }
  for (const key of ['x','y','width','height']) {
    Object.defineProperty(DOMRect.prototype, key, {
      configurable: true,
      get() { return rects.get(this)[key] },
      set(value) { rects.get(this)[key] = value }
    })
  }
  const records = brands.CSSStyleDeclaration = new WeakMap()
  const inline = new WeakMap()
  const prop = key => key === 'cssFloat' ? 'float' : key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())
  const numeric = /^\d+$/
  class CSSStyleDeclaration {
    constructor(secret, node, computed = false, pseudo = '') {
      if (secret !== token) throw new TypeError('Illegal constructor')
      const proxy = new Proxy(this, {
        get(target, key, receiver) {
          if (typeof key !== 'string' || key in target) return Reflect.get(target, key, receiver)
          return numeric.test(key) ? receiver.item(+key) : receiver.getPropertyValue(prop(key))
        },
        set(target, key, value, receiver) {
          if (typeof key !== 'string' || key in target) return Reflect.set(target, key, value, receiver)
          receiver.setProperty(prop(key), value)
          return true
        }
      })
      records.set(proxy, { node, handle: id(node), computed, pseudo })
      return proxy
    }
    get cssText() {
      const { computed, node, handle } = records.get(this)
      return computed ? '' : port.cssText?.(handle) ?? node.getAttribute('style') ?? ''
    }
    set cssText(value) {
      const { node, handle, computed } = records.get(this)
      if (computed) failure('NoModificationAllowedError')
      if (port.setCssText) port.setCssText(handle, String(value ?? ''))
      else node.setAttribute('style', value)
    }
    get length() { return this.properties().length }
    item(index) { return this.properties()[index >>> 0] ?? '' }
    properties() {
      const { handle, computed } = records.get(this)
      return port.properties?.(handle, computed) ?? []
    }
    [Symbol.iterator]() { return this.properties().values() }
    getPropertyValue(name) {
      const { handle, computed, pseudo } = records.get(this)
      if (computed && port.computed) return port.computed(handle, String(name), pseudo)
      return port.style(handle, String(name))
    }
    getPropertyPriority(name) {
      const { handle, computed } = records.get(this)
      return computed ? '' : port.priority?.(handle, String(name)) ?? ''
    }
    setProperty(name, value, priority = '') {
      const { handle, computed } = records.get(this)
      if (computed) failure('NoModificationAllowedError')
      const text = String(value ?? '')
      priority = String(priority ?? '').toLowerCase()
      if (text && priority && priority !== 'important') return
      if (port.setProperty) port.setProperty(handle, String(name), text, priority)
      else port.setStyle(handle, String(name), text)
    }
    removeProperty(name) {
      const old = this.getPropertyValue(name)
      this.setProperty(name, '')
      return old
    }
  }
  Object.assign(globalThis, { DOMRect, CSSStyleDeclaration })
  dom.computed = (node, pseudo) => {
    if (pseudo && /^(::part|::slotted)/i.test(pseudo)) throw new TypeError('Invalid pseudo-element')
    return new CSSStyleDeclaration(token, node, true, pseudo ?? '')
  }
  const finite = x => Number.isFinite(x) ? x : 0
  const sheets = new WeakMap()
  class CSSStyleSheet {
    constructor(secret,ownerNode) {
      if (secret!==token) throw TypeError('Illegal constructor')
      this.ownerNode=ownerNode
    }
    get cssRules() {
      const rules=(port.sheetRules(id(this.ownerNode)) ?? []).map(cssText=>({cssText,parentStyleSheet:this}))
      Object.defineProperty(rules,'item',{value:index=>rules[index>>>0]??null})
      return rules
    }
  }
  class HTMLStyleElement extends HTMLElement {
    get sheet(){
      if (port.sheetRules?.(id(this))==null) return null
      if (!sheets.has(this)) sheets.set(this,new CSSStyleSheet(token,this))
      return sheets.get(this)
    }
  }
  Object.assign(globalThis,{HTMLStyleElement,CSSStyleSheet})
  dom.specialize('style',HTMLStyleElement)
  function offset(node, axis) {
    const parent = node.offsetParent
    const border = parent && port.computed
      ? parseFloat(port.computed(id(parent), axis === 0 ? 'border-left-width' : 'border-top-width', '')) || 0
      : 0
    return Math.round(port.frame(id(node))[axis] - (parent ? port.frame(id(parent))[axis] + border : 0))
  }
  define(Element.prototype, {
    getBoundingClientRect() { return new DOMRect(...port.rect(id(this))) },
    getClientRects() {
      const boxed = this.isConnected && (!port.computed || !['contents', 'none'].includes(dom.computed(this).display))
      const rects = boxed ? [this.getBoundingClientRect()] : []
      Object.defineProperty(rects, 'item', { value: i => rects[i >>> 0] ?? null })
      return rects
    },
    get scrollTop() { return port.scrollMetrics(id(this))[1] },
    set scrollTop(v) { this.scrollTo({ top: v }) },
    get scrollLeft() { return port.scrollMetrics(id(this))[0] },
    set scrollLeft(v) { this.scrollTo({ left: v }) },
    scrollTo(options, y) {
      const { left = this.scrollLeft, top = this.scrollTop } = arguments.length === 2 ? { left: options, top: y } : options
      port.setScroll(id(this), finite(Number(left)), finite(Number(top)))
    },
    scrollBy(options = {}, y) {
      const { left = 0, top = 0 } = arguments.length === 2 ? {left:options, top:y} : options
      this.scrollTo(this.scrollLeft + finite(Number(left)), this.scrollTop + finite(Number(top)))
    },
    get clientWidth() { return this === document.documentElement ? innerWidth : Math.round(port.scrollMetrics(id(this))[2]) },
    get clientHeight() { return this === document.documentElement ? innerHeight : Math.round(port.scrollMetrics(id(this))[3]) },
    get scrollWidth() { return Math.round(port.scrollMetrics(id(this))[4]) },
    get scrollHeight() { return Math.round(port.scrollMetrics(id(this))[5]) }
  })
  define(HTMLElement.prototype, {
    get offsetParent() {
      if (!this.isConnected || this === document.body || this === document.documentElement) return null
      for (let p = this.parentElement; p; p = p.parentElement) {
        if (p === document.body) return p
        if (port.computed) {
          const style = dom.computed(p)
          if (style.display !== 'contents' && style.position !== 'static') return p
        }
      }
      return null
    },
    get offsetLeft() { return offset(this, 0) },
    get offsetTop() { return offset(this, 1) }
  })
  for (const C of [HTMLElement, SVGElement]) define(C.prototype, {
    get style() {
      if (!inline.has(this)) inline.set(this, new CSSStyleDeclaration(token, this))
      return inline.get(this)
    },
    set style(v) { this.style.cssText = v }
  })
  define(globalThis, {
    get innerWidth() { return Math.round(port.viewport?.()[0] ?? 0) },
    get innerHeight() { return Math.round(port.viewport?.()[1] ?? 0) },
    get devicePixelRatio() { return port.viewport?.()[2] ?? 1 },
    scrollTo(...args) { document.scrollingElement?.scrollTo(...args) },
    scrollBy(...args) { document.scrollingElement?.scrollBy(...args) },
    get scrollX() { return document.scrollingElement?.scrollLeft ?? 0 },
    get scrollY() { return document.scrollingElement?.scrollTop ?? 0 },
    get pageXOffset() { return scrollX },
    get pageYOffset() { return scrollY }
  })
})
