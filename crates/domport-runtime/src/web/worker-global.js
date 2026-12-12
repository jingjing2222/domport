(function installWorker(send, closePort, name, url) {
  'use strict'
  const listeners = new Set()
  Object.assign(globalThis, {
    self: globalThis, name, location: Object.freeze({ href: url }), onmessage: null,
    postMessage(value) {
      try { send(value) }
      catch (error) {
        const problem = new Error(error.message)
        problem.name = 'DataCloneError'
        throw problem
      }
    },
    close: closePort,
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn) },
    queueMicrotask(fn) { Promise.resolve().then(fn) }
  })
  return value => {
    const event = { data: value, type: 'message', isTrusted: true, target: self }
    if (typeof self.onmessage === 'function') self.onmessage(event)
    for (const listener of [...listeners]) {
      if (typeof listener === 'function') listener.call(self, event)
      else listener.handleEvent(event)
    }
  }
})
