(function installTasks(port, dom) {
  'use strict'
  const { brands, report, token, wrap, define, dispatch } = dom
  const microtask = queueMicrotask
  const readyStates = ['loading','interactive','complete']
  let currentScript = null, readyState = 'loading'
  define(Document.prototype, {
    get currentScript() { return this === document ? currentScript : null },
    get readyState() { return this === document ? readyState : 'complete' }
  })
  dom.currentScript = handle => {
    const previous = currentScript ? dom.id(currentScript) : 0
    currentScript = wrap(handle)
    return previous
  }
  dom.ready = state => {
    if (readyStates.indexOf(state) <= readyStates.indexOf(readyState)) return false
    readyState = state
    dispatch([document], new Event('readystatechange'), true)
    return true
  }
  dom.dispatchHost = (id, type) => {
    const path = id == null ? [globalThis] : id === 0 ? [document] : port.path(id, type).map(wrap)
    return dispatch(path, new Event(type, { bubbles: type === 'DOMContentLoaded', cancelable: type === 'beforeunload' }), true)
  }

  const handlers = new WeakMap()
  function handler(prototype, name, start) {
    Object.defineProperty(prototype, 'on' + name, {
      configurable: true, enumerable: true,
      get() { return handlers.get(this)?.get(name)?.value ?? null },
      set(value) {
        const old = handlers.get(this)?.get(name)
        if (old) this.removeEventListener(name, old.run)
        if (!handlers.has(this)) handlers.set(this, new Map())
        handlers.get(this).delete(name)
        if (typeof value !== 'function') return
        const run = event => { if (value.call(this, event) === false) event.preventDefault() }
        handlers.get(this).set(name, { value, run })
        this.addEventListener(name, run)
        start?.(this)
      }
    })
  }
  dom.handler = handler
  for (const name of ['click','load','error','input','change','focus','blur','keydown','keyup','submit','scroll','resize','pageshow','pagehide','readystatechange']) {
    for (const object of [globalThis, Document.prototype, HTMLElement.prototype]) handler(object, name)
  }

  // Operation IDs and event queues are local to a single realm. JavaScript
  // never advances the clock. Host task dispatch and rendering do that.
  const timers = new Map(), frames = new Map(), posted = []
  const now = Date.now()
  let clock = 0, serial = 0, nesting = 0
  Object.defineProperty(globalThis, 'performance', {
    configurable: true, value: { timeOrigin: now, now: () => clock }
  })
  const allocate = () => {
    do { serial = serial >= 0x7fffffff ? 1 : serial + 1 } while (timers.has(serial) || frames.has(serial))
    return serial
  }
  function timer(repeat, fn, timeout, args) {
    const index = allocate()
    const run = typeof fn === 'function' ? fn : Function(String(fn))
    const delay = Math.max(timeout, nesting >= 5 ? 4 : 0)
    timers.set(index, { run, args, repeat, delay, at: clock + delay, level: nesting + 1 })
    return index
  }
  const invoke = (fn, ...args) => {
    try { Reflect.apply(fn, globalThis, args) } catch (error) { report(error) }
  }
  function earliest() {
    let key = null
    for (const [id, item] of timers) {
      if (key === null || item.at < timers.get(key).at) key = id
    }
    return key
  }
  dom.nextTimer = () => timers.get(earliest())?.at ?? null
  dom.postTask = fn => posted.push(fn)
  let turn = 0
  dom.runTask = time => {
    clock = time
    for (let i = 0; i < 3; ++i) {
      const source = (turn++) % 3
      if (source === 0 && posted.length) { invoke(posted.shift()); return true }
      if (source === 1 && dom.pollWorker?.()) return true
      if (source !== 2) continue
      const id = earliest(), task = timers.get(id)
      if (!task || task.at > clock) continue
      if (!task.repeat) timers.delete(id)
      nesting = task.level
      invoke(task.run, ...task.args)
      nesting = 0
      if (task.repeat && timers.has(id)) {
        task.at = clock + Math.max(task.delay, task.level >= 5 ? 4 : 0)
        ++task.level
        timers.delete(id)
        timers.set(id, task)
      }
      return true
    }
    return false
  }
  dom.beginFrame = time => { clock = time; return [...frames.keys()] }
  dom.runFrame = id => {
    const callback = frames.get(id)
    if (!callback) return false
    frames.delete(id)
    invoke(callback, clock)
    return true
  }
  class Window extends EventTarget {
    constructor() { throw new TypeError('Illegal constructor') }
    setTimeout(fn, timeout, ...args) { return timer(false, fn, timeout, args) }
    setInterval(fn, timeout, ...args) { return timer(true, fn, timeout, args) }
    clearTimeout(id) { timers.delete(id) }
    clearInterval(id) { timers.delete(id) }
    queueMicrotask(callback) { microtask(callback) }
    requestAnimationFrame(callback) {
      const id = allocate()
      frames.set(id, callback)
      return id
    }
    cancelAnimationFrame(id) { frames.delete(id) }
    getComputedStyle(node, pseudo) { return dom.computed(node, pseudo) }
  }
  const signals = brands.AbortSignal = new WeakMap(), controllers = brands.AbortController = new WeakMap()
  dom.onAbort = (signal, remove) => {
    const steps = signals.get(signal).steps
    steps.add(remove)
    return () => steps.delete(remove)
  }
  const abort = (signal, reason) => {
    const state = signals.get(signal)
    if (state.aborted) return
    state.aborted = true
    state.reason = reason === undefined ? new DOMException('The operation was aborted', 'AbortError') : reason
    // Removing listeners is an abort algorithm, so propagation and an
    // earlier author listener cannot prevent cleanup.
    for (const remove of state.steps) remove()
    state.steps.clear()
    dispatch([signal], new Event('abort'), true)
  }
  class AbortSignal extends EventTarget {
    constructor(secret) {
      super()
      if (secret !== token) throw new TypeError('Illegal constructor')
      signals.set(this, { aborted: false, reason: undefined, steps: new Set() })
    }
    get aborted() { return signals.get(this).aborted }
    get reason() { return signals.get(this).reason }
    throwIfAborted() { if (this.aborted) throw this.reason }
    static abort(reason) {
      const signal = new AbortSignal(token)
      abort(signal, reason)
      return signal
    }
    static timeout(delay) {
      const signal = new AbortSignal(token)
      setTimeout(() => abort(signal, new DOMException('The operation timed out', 'TimeoutError')), delay)
      return signal
    }
  }
  handler(AbortSignal.prototype, 'abort')
  class AbortController {
    constructor() { controllers.set(this, new AbortSignal(token)) }
    get signal() { return controllers.get(this) }
    abort(reason) { abort(this.signal, reason) }
  }
  Object.assign(globalThis, { Window, AbortSignal, AbortController })
  dom.finish = () => {
    // Window named properties live below regular Window members. Resolve
    // IDs on demand, including elements inserted by the streaming parser.
    const root = document
    const inherited = Object.create(EventTarget.prototype)
    const lookup = key => {
      if (typeof key !== 'string' || !key || key.startsWith('__dp_')) return null
      if (/^(0|[1-9]\d*)$/.test(key)) return dom.indexedFrame?.(key)
      return root.getElementById(key)
    }
    Object.setPrototypeOf(Window.prototype, new Proxy(inherited, {
      has(target,key) { return Reflect.has(target,key) || !!lookup(key) },
      get(target,key,receiver) {
        return Reflect.has(target,key) ? Reflect.get(target,key,receiver) : lookup(key) ?? undefined
      }
    }))
    Object.setPrototypeOf(globalThis, Window.prototype)
    for (const name of ['setTimeout','setInterval','clearTimeout','clearInterval','requestAnimationFrame',
      'cancelAnimationFrame','queueMicrotask','getComputedStyle','addEventListener','removeEventListener','dispatchEvent']) {
      globalThis[name] = Window.prototype[name].bind(globalThis)
    }
  }
})
