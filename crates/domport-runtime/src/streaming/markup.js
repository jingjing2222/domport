(function installDynamicMarkup(dynamic) {
  'use strict'
  const atInsertionPoint = document.write
  const instance = document
  const check = receiver => {
    if (receiver !== instance) throw new TypeError('Illegal invocation')
  }
  function write(receiver, parts, suffix) {
    check(receiver)
    const text = parts.map(String).join('') + suffix
    if (!dynamic(1, text)) atInsertionPoint(text)
  }
  const methods = {
    open(...args) {
      check(this)
      if (args.length >= 3) throw new DOMException('Window creation is unavailable', 'NotSupportedError')
      dynamic(0, '')
      return this
    },
    write(...args) { write(this, args, '') },
    writeln(...args) { write(this, args, '\n') },
    close() { check(this); dynamic(2, '') }
  }
  for (const [name, value] of Object.entries(methods))
    Object.defineProperty(instance, name, { value, configurable: true, writable: true })
})
