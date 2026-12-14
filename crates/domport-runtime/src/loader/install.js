// Private native closures stay in this document's realm.
(function installHtml(write, encoding, url) {
  'use strict'
  const join = parts => parts.map(part => String(part)).join('')
  // A network realm already exposes the active URL through its history.
  // The parser's fallback base can belong to a different origin in srcdoc.
  if (!Object.prototype.hasOwnProperty.call(document, 'URL')) {
    Object.defineProperties(document, {
      URL: { get: () => url, configurable: true },
      documentURI: { get: () => url, configurable: true }
    })
  }
  Object.defineProperties(document, {
    characterSet: { get: () => encoding(), configurable: true },
    contentType: { get: () => 'text/html', configurable: true },
    write: { value: (...parts) => write(join(parts)), writable: true, configurable: true },
    writeln: { value: (...parts) => write(join(parts) + '\n'), writable: true, configurable: true }
  })
})
