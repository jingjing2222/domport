(function installResourceElements(port, dom) {
  'use strict'
  if (!port.imageChanged) return
  const { id, specialize, wrap } = dom
  // A detached image preloader may be the only owner of its listeners.
  // The trusted dispatch path owns the target before dropping this edge.
  const loading = new Map()
  dom.settleImage = handle => loading.delete(handle)
  dom.collectImages = () => {
    const retired = port.takeRetiredImages()
    if (retired) for (const handle of retired) loading.delete(handle)
  }
  class HTMLImageElement extends HTMLElement {
    get currentSrc() { return port.currentImage(id(this)) }
    get naturalWidth() { return port.imageDimension(id(this), true) }
    get naturalHeight() { return port.imageDimension(id(this), false) }
    get complete() { return (!this.src && !this.srcset) || port.imageComplete(id(this)) || !!this.naturalWidth }
    get width() { return this.hasAttribute('width') ? Number(this.getAttribute('width')) >>> 0 : this.naturalWidth }
    set width(value) { this.setAttribute('width', Number(value) >>> 0) }
    get height() { return this.hasAttribute('height') ? Number(this.getAttribute('height')) >>> 0 : this.naturalHeight }
    set height(value) { this.setAttribute('height', Number(value) >>> 0) }
  }
  class HTMLSourceElement extends HTMLElement {}
  class HTMLLinkElement extends HTMLElement {}
  class HTMLPictureElement extends HTMLElement {}
  class HTMLBaseElement extends HTMLElement {}
  const classes = {img:HTMLImageElement, source:HTMLSourceElement, link:HTMLLinkElement,
    picture:HTMLPictureElement, base:HTMLBaseElement}
  for (const [tag,C] of Object.entries(classes)) {
    specialize(tag,C)
    globalThis[C.name] = C
  }
  function Image(width, height) {
    if (!new.target) throw new TypeError('Use new Image()')
    const image = document.createElement('img')
    if (width !== undefined) image.width = width
    if (height !== undefined) image.height = height
    return image
  }
  Image.prototype = HTMLImageElement.prototype
  globalThis.Image = Image
  function reflect(C, keys) {
    for (const key of keys.split(' ')) {
      const name = key.toLowerCase()
      Object.defineProperty(C.prototype, key, {
        configurable:true, enumerable:true,
        get() {
          const value = this.getAttribute(name)
          if (value !== null && (name === 'src' || name === 'href')) return port.resourceURL(value)
          return value ?? (name === 'crossorigin' ? null : '')
        },
        set(value) {
          if (value == null && name === 'crossorigin') this.removeAttribute(name)
          else this.setAttribute(name,value)
        }
      })
    }
  }
  reflect(HTMLImageElement,'src srcset sizes alt crossOrigin loading decoding referrerPolicy fetchPriority')
  reflect(HTMLSourceElement,'src srcset sizes media')
  reflect(HTMLLinkElement,'href rel as crossOrigin integrity media referrerPolicy imageSrcset imageSizes')
  reflect(HTMLBaseElement,'href')
  reflect(HTMLIFrameElement,'src loading referrerPolicy srcdoc')
  for (const method of ['setAttribute','setAttributeNS']) {
    const write = port[method]
    if (!write) continue
    port[method] = (...args) => {
      const result = write(...args)
      const name = method === 'setAttribute' ? args[1] : (!args[1] ? args[2] : '')
      if (['src','srcset','sizes'].includes(name) && port.name(args[0]) === 'img') {
        const handle = args[0]
        if (port.imageChanged(handle)) loading.set(handle, wrap(handle))
      }
      return result
    }
  }
})
