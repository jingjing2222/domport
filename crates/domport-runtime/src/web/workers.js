(function installMessagePorts(port, dom) {
  'use strict'
  const { targets, events, dispatch, failure, token, handler, postTask } = dom
  function check(value, seen = new Set()) {
    if (typeof value === 'symbol' || typeof value === 'function' || targets.has(value) || events.has(value)) {
      failure('DataCloneError', 'This object cannot be cloned')
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (value instanceof Map) for (const [key, item] of value) { check(key, seen); check(item, seen) }
    else if (value instanceof Set) for (const item of value) check(item, seen)
    else if (!ArrayBuffer.isView(value)) {
      for (const name of Object.keys(value)) check(value[name], seen)
    }
  }
  function copy(value, action) {
    check(value)
    try { return action(value) }
    catch (e) {
      if (e instanceof DOMException) throw e
      failure('DataCloneError', 'This object cannot be cloned')
    }
  }
  class MessageEvent extends Event {
    constructor(kind, init = {}) {
      super(kind, init)
      this.data = init.data === undefined ? null : init.data
      this.origin = init.origin ?? ''
      this.source = init.source ?? null
      this.ports = init.ports ?? []
    }
  }
  class ErrorEvent extends Event {
    constructor(kind, init = {}) {
      super(kind, init)
      this.message = init.message ?? ''
      this.error = init.error ?? null
    }
  }
  function message(target, data) {
    const event = new MessageEvent('message', { data })
    event.data = data
    dispatch([target], event, true)
  }
  const endpoints = new WeakMap()
  class MessagePort extends EventTarget {
    constructor(secret) {
      super()
      if (secret !== token) throw new TypeError('Illegal constructor')
      endpoints.set(this, { live: false, closed: false, peer: null, waiting: [] })
    }
    start() {
      const state = endpoints.get(this)
      if (state.closed || state.live) return
      state.live = true
      for (const item of state.waiting) postTask(item)
      state.waiting.length = 0
    }
    close() {
      const state = endpoints.get(this)
      state.closed = true
      state.peer = null
      state.waiting.length = 0
    }
    postMessage(data) {
      const peer = endpoints.get(this).peer
      const target = endpoints.get(peer)
      if (!target || target.closed) return
      const result = copy(data, port.clone)
      const deliver = () => { if (!target.closed) message(peer, result) }
      if (target.live) postTask(deliver)
      else target.waiting.push(deliver)
    }
  }
  handler(MessagePort.prototype, 'message', port => port.start())
  class MessageChannel {
    constructor() {
      const a = this.port1 = new MessagePort(token)
      const b = this.port2 = new MessagePort(token)
      endpoints.get(a).peer = b
      endpoints.get(b).peer = a
    }
  }
  const workers = new Map(), ids = new WeakMap()
  dom.brands.Worker = new WeakSet()
  class Worker extends EventTarget {
    constructor(url, options) {
      super()
      const id = port.workerStart(url, options.type === 'module', options.name)
      dom.brands.Worker.add(this)
      ids.set(this, id)
      workers.set(id, this)
    }
    postMessage(value) {
      const id = ids.get(this)
      if (id) copy(value, item => port.workerSend(id, item))
    }
    terminate() {
      const id = ids.get(this)
      if (!id) return
      ids.delete(this)
      workers.delete(id)
      port.workerStop(id)
    }
  }
  handler(Worker.prototype, 'message')
  handler(Worker.prototype, 'error')
  dom.pollWorker = () => {
    const response = port.workerPoll()
    if (!response) return false
    const worker = workers.get(response.id)
    if (worker) {
      if (response.error !== undefined) {
        const event = new ErrorEvent('error', { cancelable: true, message: response.error })
        if (dispatch([worker], event, true)) dom.report(response.error)
        worker.terminate()
      } else message(worker, response.data)
    }
    return true
  }
  Object.assign(globalThis, { MessageEvent, ErrorEvent, MessagePort, MessageChannel, Worker,
    structuredClone: value => copy(value, port.clone) })
})
