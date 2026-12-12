(function installWorker(send, closePort, name, url, report) {
  'use strict'
  const scope = globalThis
  const listeners = { message: new Map(), error: new Map() }
  const handlers = { message: null, error: null }
  // Event handler attributes occupy one position in registration order.
  for (const type of Object.keys(listeners)) {
    Object.defineProperty(scope, 'on' + type, {
      enumerable: true, configurable: true,
      get() { return handlers[type] },
      set(fn) {
        handlers[type] = typeof fn === 'function' ? fn : null
        if (!handlers[type]) listeners[type].delete(handlers)
        else if (!listeners[type].has(handlers)) listeners[type].set(handlers, {})
      }
    })
  }
  function errorText(error) {
    try { return String(error).slice(0, 8192) }
    catch { return 'Worker listener threw' }
  }
  function exception(error) {
    const message = errorText(error)
    if (!dispatch({ message, error, type: 'error', filename: url, target: scope,
      isTrusted: true, cancelable: true })) report(message)
  }
  function dispatch(event) {
    const type = event.type
    const group = listeners[type]
    let stopped = false, canceled = false, current = scope
    Object.defineProperties(event, {
      currentTarget: { get() { return current } },
      defaultPrevented: { get() { return canceled } }
    })
    event.preventDefault = () => { if (type === 'error') canceled = true }
    event.stopImmediatePropagation = () => { stopped = true }
    for (const [key, options] of [...group]) {
      if (stopped) break
      if (group.get(key) !== options) continue
      if (options.once) group.delete(key)
      try {
        const listener = key === handlers ? handlers[type] : key
        if (key === handlers && type === 'error') {
          if (listener.call(scope, event.message, url, 0, 0, event.error) === true) canceled = true
        } else if (typeof listener === 'function') listener.call(scope, event)
        else listener.handleEvent(event)
      } catch (error) {
        // Neither a throwing handler nor a secondary reporting error should
        // unwind receive() or prevent another listener processing this task.
        if (type === 'error') report(errorText(error))
        else exception(error)
      }
    }
    current = null
    return canceled
  }
  Object.assign(scope, {
    self: scope, name, location: Object.freeze({ href: url }),
    postMessage(value) {
      try { send(value) }
      catch (error) {
        const problem = new Error(error.message)
        problem.name = 'DataCloneError'
        throw problem
      }
    },
    close: closePort,
    addEventListener(type, fn, options) {
      if (fn != null && Object.hasOwn(listeners, type) && !listeners[type].has(fn)) {
        listeners[type].set(fn, { once: !!options?.once })
      }
    },
    removeEventListener(type, fn) {
      if (Object.hasOwn(listeners, type)) listeners[type].delete(fn)
    },
    queueMicrotask(fn) { Promise.resolve().then(fn) }
  })
  return data => dispatch({ data, type: 'message', isTrusted: true, target: scope })
})
