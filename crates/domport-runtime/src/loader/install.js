// Private native closures stay in this document's realm.
(function installHtml(write, encoding, url) {
  'use strict'
  const join = parts => parts.map(part => String(part)).join('')
  Object.defineProperties(document, {
    URL: { get: () => url, configurable: true },
    documentURI: { get: () => url, configurable: true },
    characterSet: { get: () => encoding(), configurable: true },
    contentType: { get: () => 'text/html', configurable: true },
    write: { value: (...parts) => write(join(parts)), writable: true, configurable: true },
    writeln: { value: (...parts) => write(join(parts) + '\n'), writable: true, configurable: true }
  })
})
