// Test build only. A supplied response port handles this fixture's text
// requests. It has no socket, credential or native extension access.
(function installFixtureTransport(request) {
  'use strict'
  globalThis.fetch = async (input, init = {}) => {
    const value = request(String(input), String(init.method ?? 'GET').toUpperCase(), String(init.body ?? ''))
    return { ok: true, status: 200, async text() { return value } }
  }
})
