import assert from 'node:assert/strict'
import { scriptFailure } from './browser.mjs'

const navigation = '@wordpress/block-library/navigation/view'
const interactivity = '@wordpress/interactivity'

// Derive the identities from the original response. A second URL for the
// navigation tag would create a second module instance, even with equal bytes.
export function moduleEntries(html, origin) {
  const map = html.match(/<script type="importmap"[^>]*>([\s\S]*?)<\/script>/)
  assert(map, 'Missing import map')
  const { imports } = JSON.parse(map[1])
  const tags = [...html.matchAll(/<script type="module"[^>]*>/g)].map(([tag]) => tag)
  function entry(id) {
    const selected = tags.filter(tag => tag.includes('id="' + id + '-js-module"'))
    assert.equal(selected.length, 1, 'Expected one ' + id + ' module tag')
    return selected[0].match(/\bsrc="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
  }
  const entries = { counter: entry('field-notes/counter'), navigation: entry(navigation), runtime: imports[interactivity] }
  const index = id => tags.findIndex(tag => tag.includes('id="' + id + '-js-module"'))
  assert(index('field-notes/counter') < index(navigation),
    'Counter must register its static graph before standalone navigation')
  assert(entries.navigation === imports[navigation], 'Navigation import must identify the enqueued module')
  assert.equal(new Set(Object.values(entries)).size, 3)
  for (const url of Object.values(entries)) {
    assert(typeof url === 'string' && URL.canParse(url) && new URL(url).origin === origin, 'Unscoped module')
  }
  return entries
}

export async function moduleBarrier(site, browser, entries, held) {
  const peer = held === 'navigation' ? 'counter' : 'navigation'
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block',
    viewport: { width: 412, height: 840 } })
  const release = Promise.withResolvers()
  const errors = [], denied = []
  let waiting = false
  const completed = new Set()
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin !== site.origin) {
        denied.push(route.request().resourceType())
        return route.abort()
      }
      if (url.href === entries[held]) {
        waiting = true
        await release.promise
      }
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(scriptFailure(error, 'module', held)))
    page.on('requestfinished', request => {
      for (const [id, url] of Object.entries(entries)) if (request.url() === url) completed.add(id)
    })
    // Wait for the peer's actual response body and an interactive document.
    // The browser must still be unable to activate the counter at this point.
    const [, response, , home] = await Promise.all([
      page.waitForRequest(request => request.url() === entries[held]),
      page.waitForResponse(reply => reply.url() === entries[peer]),
      page.waitForEvent('requestfinished', request => request.url() === entries[peer]),
      page.goto(site.url, { waitUntil: 'commit' })
    ])
    assert.equal(home.status(), 200)
    assert.equal(response.status(), 200)
    assert.equal(await response.finished(), null)
    await page.waitForFunction(() => document.readyState !== 'loading' && document.getElementById('steps'))
    assert(waiting && completed.has(peer) && !completed.has(held), 'Missing response inversion')
    const before = await page.evaluate(() => [document.getElementById('take-step').disabled,
      document.getElementById('steps').textContent, window.walkLog.filter(s => s === 'counter').length])
    assert.deepEqual(before, [true, '0', 0], 'Counter ran before the graph completed')
    release.resolve()
    await page.waitForLoadState('load')
    await page.locator('#take-step:not([disabled])').click()
    await page.waitForFunction(() => document.getElementById('steps').textContent === '1')
    const actions = await page.evaluate(() => window.walkLog.filter(s => s === 'counter' || s.startsWith('step:')))
    assert.deepEqual(actions, ['counter', 'step:1'])
    assert.deepEqual([...completed].sort(), ['counter', 'navigation', 'runtime'])
    assert.deepEqual(denied, [])
    assert.deepEqual(errors, [])
    return { held, first: peer, before, actions, completed: [...completed], errors }
  } finally {
    release.resolve()
    await context.close()
  }
}
