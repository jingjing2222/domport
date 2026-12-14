import assert from 'node:assert/strict'
import { sha256, pin } from './assets.mjs'
import { safePath } from './gateway.mjs'

const mainPaths = ['/wp-content/', '/wp-includes/', '/wp-admin/', '/wp-login.php']
const noncePattern = /("(?:restNonce|ajaxNonce)":")([^"]+)(")/g

export function emittedTags(html) {
  const fields = {}
  const tags = {}
  for (const hook of ['wp_head', 'wp_footer']) {
    const body = html.split('<!-- ' + hook + ':start -->')[1]?.split('<!-- ' + hook + ':end -->')[0]
    assert.ok(body && html.includes('<!-- ' + hook + ':end -->'), 'Missing ' + hook)
    fields[hook] = sha256(body)
    tags[hook] = body.replace(noncePattern, '$1[redacted]$3')
  }
  const text = tags.wp_head + tags.wp_footer
  assert.match(tags.wp_head, /id=["']notes-head-js-before["']/)
  assert.match(tags.wp_head, /id=["']notes-head-js-after["']/)
  assert.match(tags.wp_footer, /id=["']notes-footer-js["']/)
  assert.match(text, /<script [^>]*deferred\.js[^>]*\sdefer(?:[=>\s])/)
  assert.match(text, /<script [^>]*async\.js[^>]*\sasync(?:[=>\s])/)
  assert.match(text, /<script type="importmap"[^>]*>[\s\S]*?@wordpress\\?\/interactivity/)
  assert.match(text, /<script type="module"[^>]*counter\.mjs/)
  assert.match(text, /<link [^>]*modulepreload/)
  const order = ['jquery.min.js', 'notes-head-js-before', 'notes-head-js"', 'notes-head-js-after']
    .map(name => text.indexOf(name))
  assert.ok(order[0] >= 0 && order.every((n, i) => !i || order[i - 1] < n), 'Header dependency order')
  assert.equal((text.match(/\[redacted\]/g) ?? []).length, 2)
  return { tags, originalSHA256: fields, redactions: ['restNonce', 'ajaxNonce'] }
}

function urlPath(site, path) {
  const url = new URL(path, site.url)
  assert.equal(url.origin, site.origin)
  return url.pathname
}

// A prefetched document can commit without a new response at click time.
// Login and logout can also return to the same URL. Observe the main-frame
// commit and load separately, then verify the actual path and page content.
const actions = ['#recent-walks a', '#find-walk button', '#send-note button', '#sign-in', '#wp-submit', '#sign-out']
async function visit(page, selector) {
  const action = actions.indexOf(selector)
  assert.ok(action >= 0)
  const progress = { action, document: false, loaded: false, clicked: false }
  try {
    await Promise.all([
      page.waitForEvent('framenavigated', frame => frame === page.mainFrame())
        .then(() => { progress.document = true }),
      page.waitForEvent('load').then(() => { progress.loaded = true }),
      page.locator(selector).first().click().then(() => { progress.clicked = true })
    ])
  } catch (error) {
    // Never include the request URL, page text, or submitted credentials.
    console.error('Incomplete site navigation', JSON.stringify(progress))
    throw error
  }
}

async function text(page, selector, expected) {
  const node = page.locator(selector).first()
  await node.waitFor({ state: 'visible' })
  assert.equal((await node.textContent()).trim(), expected)
}

async function documents(site, page) {
  const path = () => safePath(page.url(), site.origin)
  const routes = [path()]
  const home = urlPath(site, '.')
  await text(page, '#recent-walks a', 'Ridge path')
  const postLink = await page.locator('#recent-walks a').first().getAttribute('href')
  assert.equal(urlPath(site, postLink), home + 'ridge-path/')
  await visit(page, '#recent-walks a')
  assert.equal(path(), home + 'ridge-path/')
  assert.ok((await page.locator('body').innerText()).includes('Kestrels followed the ridge. 능선을 걷다.'))
  routes.push(path())
  await page.locator('#read-details').click()
  await page.waitForURL('**/#details')
  await text(page, '#details', 'The marked path crosses a low stone wall.')
  routes.push(path() + '#details')
  await page.goBack()
  assert.equal(new URL(page.url()).hash, '')
  await page.goBack()
  assert.equal(path(), home)
  routes.push(path())
  await page.goForward()
  assert.equal(path(), home + 'ridge-path/')
  routes.push(path())
  await page.goForward()
  assert.equal(new URL(page.url()).hash, '#details')
  await page.locator('#search-terms').fill('Kestrels')
  await visit(page, '#find-walk button')
  assert.equal(new URL(page.url()).searchParams.get('s'), 'Kestrels')
  assert.equal(path(), home + '?s')
  const searchPage = await page.locator('main').first().textContent()
  assert.ok(searchPage.includes('Ridge path') && searchPage.includes('Kestrels followed') && !searchPage.includes('On the coast we counted'), 'Search results')
  routes.push(path())
  await page.locator('#note').fill('Ridge')
  const [redirect] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST'),
    visit(page, '#send-note button')
  ])
  assert.equal(redirect.status(), 303)
  const target = new URL(redirect.headers().location)
  assert.equal(target.origin, site.origin)
  assert.equal(target.pathname, home)
  assert.equal(target.searchParams.get('sent'), '1')
  await text(page, '#receipt', 'Note received')
  routes.push(path())
  return { routes, post: safePath(redirect.url(), site.origin), redirect: redirect.status() }
}

async function interactions(site, page) {
  const initial = await page.evaluate(async () => {
    await document.fonts.ready
    return {
      scripts: window.walkLog, jquery: window.jQuery?.fn.jquery,
      before: document.querySelector('#steps').textContent,
      marker: document.querySelector('#marker').naturalWidth,
      style: getComputedStyle(document.querySelector('#field-notes')).backgroundColor,
      font: [...document.fonts].some(face => face.family.includes('Trail Sans') && face.status === 'loaded'),
      frame: document.querySelector('#weather').contentDocument.querySelector('p').textContent,
      rest: new URL(walkSettings.rest).pathname, ajax: new URL(walkSettings.ajax).pathname
    }
  })
  assert.equal(initial.jquery, pin.components.coreJQuery)
  assert.equal(initial.before, '0')
  assert.ok(initial.marker > 0 && initial.font)
  assert.equal(initial.frame, 'Clear skies')
  assert.equal(initial.style, 'rgb(240, 246, 239)')
  assert.equal(initial.rest, urlPath(site, 'wp-json/field-notes/v1/notebook'))
  assert.equal(initial.ajax, new URL('wp-admin/admin-ajax.php', site.coreURL).pathname)
  const expected = ['config', 'header:' + pin.components.coreJQuery, 'after-header',
    'footer', 'deferred:interactive', 'counter', 'async']
  assert.deepEqual(initial.scripts.toSorted(), expected.toSorted())
  assert.deepEqual(initial.scripts.slice(0, 3), expected.slice(0, 3))
  assert.ok(initial.scripts.indexOf('footer') < initial.scripts.indexOf('deferred:interactive'))
  await page.locator('#take-step:not([disabled])').waitFor()
  const steps = []
  for (let i = 1; i <= 3; i++) {
    await page.locator('#take-step').click()
    await page.waitForFunction(count => document.querySelector('#steps').textContent === String(count), i)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await text(page, '#steps', String(i))
    steps.push(i)
  }
  assert.deepEqual(await page.evaluate(() => walkLog.filter(s => s.startsWith('step:'))), ['step:1','step:2','step:3'])
  return { ...initial, steps }
}

async function privileges(page, kind) {
  const response = {}
  for (const channel of ['rest', 'ajax']) {
    const from = channel === 'rest' ? '/field-notes/v1/notebook' : '/wp-admin/admin-ajax.php'
    const requested = page.waitForResponse(r => new URL(r.url()).pathname.endsWith(from))
    await page.locator('#' + channel).click()
    const result = await requested
    response[channel] = result.status()
    if (kind === 'member') assert.equal(result.status(), 200)
    else if (channel === 'ajax' || kind === 'expired') assert.equal(result.status(), 403)
    else assert.equal(result.status(), 401)
    const expected = kind === 'member' ? 'Subscriber notes' : 'Sign in required'
    await page.waitForFunction(([id, expected]) => document.getElementById(id + '-result').textContent === expected,
      [channel, expected])
  }
  return response
}

// WebKit can satisfy an import from memory in just one half of a pair.
// Finish the page's module graph, then check the advertised preloads over
// the network in the same browser and cookie jar. This gives the replay
// a real response for each session, without reading or updating the cache.
async function checkSessionModules(page) {
  await page.waitForFunction(() => window.walkLog?.includes('counter'))
  const checked = await page.evaluate(async () => {
    const links = [...document.querySelectorAll('link[rel~="modulepreload"]')]
    const urls = new Set(links.map(link => link.href))
    for (const url of urls) {
      const response = await fetch(url, { mode: 'same-origin', credentials: 'same-origin',
        cache: 'no-store', redirect: 'error' })
      if (response.status !== 200 || !/^(?:text|application)\/javascript\b/i.test(response.headers.get('content-type')) ||
          !(await response.arrayBuffer()).byteLength) return false
    }
    return urls.size > 0
  })
  assert.equal(checked, true)
}

async function login(site, page, account, secrets) {
  const url = await page.locator('#sign-in').getAttribute('href')
  assert.equal(urlPath(site, url), new URL('wp-login.php', site.coreURL).pathname)
  await visit(page, '#sign-in')
  // Core's password strength loader appends its script at load. Do not race
  // navigation against this optional dynamic request in one half of a pair.
  // WordPress schedules wp_attempt_focus separately from the strength
  // loader. Filling during that focus change can direct the password input
  // to the username field, leaving the form invalid and no POST on the wire.
  await Promise.all([
    page.waitForFunction(() => typeof window.zxcvbn === 'function'),
    page.locator('#user_login:focus').waitFor()
  ])
  await page.locator('#user_login').fill(account.username)
  await page.locator('#user_pass').fill(account.password)
  assert.ok(await page.locator('#loginform').evaluate(form => form.matches(':valid')),
    'WordPress login form did not accept the fixture inputs')
  const [submission] = await Promise.all([
    page.waitForRequest(request => request.isNavigationRequest() && request.frame() === page.mainFrame() &&
      request.method() === 'POST' && new URL(request.url()).pathname === new URL('wp-login.php', site.coreURL).pathname),
    visit(page, '#wp-submit')
  ])
  assert.match(submission.headers()['content-type'] ?? '', /^application\/x-www-form-urlencoded(?:;|$)/i)
  await text(page, '#reader', 'Subscriber')
  await checkSessionModules(page)
  const cookies = await page.context().cookies()
  for (const cookie of cookies) if (cookie.value.length > 16) secrets.add(cookie.value)
  const loggedIn = cookies.filter(c => c.name.startsWith('wordpress_logged_in_'))
  const paths = loggedIn.map(c => c.path).sort()
  assert.ok(loggedIn.length > 0 && loggedIn.every(c => c.httpOnly && c.secure))
  assert.deepEqual(paths, [...new Set([new URL(site.url).pathname, new URL(site.coreURL).pathname])].sort())
  return paths
}

async function sessions(site, page, account, mode, secrets) {
  const nonces = async () => {
    const values = await page.evaluate(() => [walkSettings.restNonce, walkSettings.ajaxNonce])
    assert.ok(values.every(n => typeof n === 'string' && n.length >= 8))
    for (const value of values) secrets.add(value)
    return values
  }
  const visitor = await nonces()
  const denied = await privileges(page, 'visitor')
  const paths = await login(site, page, account, secrets)
  const signedIn = await nonces()
  assert.ok(visitor.every((n, i) => n !== signedIn[i]), 'Nonces must be user-specific')
  const member = await privileges(page, 'member')
  await visit(page, '#sign-out')
  await text(page, '#reader', 'Visitor')
  assert.ok(!(await page.context().cookies()).some(c => c.name.startsWith('wordpress_logged_in_')))
  await checkSessionModules(page)
  const signedOut = await privileges(page, 'visitor')
  await login(site, page, account, secrets)
  const second = await nonces()
  assert.ok(second.every((n, i) => n !== signedIn[i]), 'New session did not rotate nonces')
  if (mode === 'live') account.expire()
  const expired = await privileges(page, 'expired')
  await page.reload()
  await text(page, '#reader', 'Visitor')
  const afterExpiry = await privileges(page, 'visitor')
  return { denied, member, signedOut, expired, afterExpiry, paths,
    distinctNonces: true, rotatedNonces: true, logoutRemovedCookies: true }
}

// A thrown message can include cookie values, nonces or a complete URL.
// Only emit closed categories and coordinates from recognised script names.
export function scriptFailure(error, phase, lifecycle) {
  const names = ['SyntaxError', 'AbortError', 'TypeError', 'RangeError', 'ReferenceError',
    'NetworkError', 'SecurityError', 'InvalidStateError', 'NotAllowedError']
  const categories = [
    ['initialization', /before initialization|uninitialized (?:binding|variable)/i],
    ['aborted', /abort|cancel/i], ['policy', /cors|cross.origin|content security|not allowed/i],
    ['module', /import|module|specifier/i], ['network', /fetch|network|load failed/i],
    ['missing', /not defined|can't find variable|undefined|null is not an object/i],
    ['json', /JSON|unexpected token/i], ['worker', /worker/i], ['context', /context|document|frame/i]
  ]
  const file = /\/(counter\.mjs|interactivity\/index\.min\.js|navigation\/view\.min\.js|(?:header|footer|deferred|async|index\.min|jquery\.min|zxcvbn(?:\.min)?|wp-emoji-loader\.min)\.js)(?:[?#][^\s:]*)?:(\d{1,6}):(\d{1,7})(?=[\s)]|$)/m
    .exec(String(error.stack))
  return { phase, lifecycle,
    type: names.includes(error.name) ? error.name : 'Error',
    category: categories.find(([, pattern]) => pattern.test(String(error.message)))?.[0] ?? 'other',
    source: file?.[1] ?? 'unknown', line: file ? Number(file[2]) : null,
    column: file ? Number(file[3]) : null }
}

export async function exercise(site, browser, account, mode, javaScriptEnabled, secrets) {
  // Playwright's browser context has no per-origin CA store. Restrict that
  // context to this one private endpoint. site.fetch used strict CA checks.
  const context = await browser.newContext({ javaScriptEnabled, ignoreHTTPSErrors: true,
    serviceWorkers: 'block', viewport: { width: 412, height: 840 } })
  const denied = []
  const errors = []
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === site.origin) return route.continue()
    denied.push(url.hostname)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12_000)
  let phase = 'entry', lifecycle = 'new'
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) lifecycle = 'navigated'
  })
  page.on('domcontentloaded', () => { lifecycle = 'interactive' })
  page.on('load', () => { lifecycle = 'complete' })
  page.on('pageerror', error => {
    const detail = scriptFailure(error, phase, lifecycle)
    errors.push(detail)
    console.error('Browser script exception', JSON.stringify(detail))
  })
  const assets = new Set()
  page.on('response', response => {
    // Session probes must not count as the page's own asset loads.
    if (response.request().resourceType() === 'fetch') return
    const path = new URL(response.url()).pathname
    if (response.status() === 200 && mainPaths.some(p => path.includes(p))) assets.add(path)
  })
  try {
    const home = await page.goto(site.url)
    assert.equal(home.status(), 200)
    await text(page, '#reader', 'Visitor')
    await text(page, '#steps', '0')
    const observation = {}
    phase = 'interactions'
    if (javaScriptEnabled) observation.initial = await interactions(site, page)
    phase = 'documents'
    observation.documents = await documents(site, page)
    phase = 'sessions'
    if (javaScriptEnabled) observation.sessions = await sessions(site, page, account, mode, secrets)
    assert.deepEqual(errors, [], 'Unexpected script exceptions')
    assert.deepEqual(denied, [], 'Unexpected external requests')
    const prefix = new URL(site.coreURL).pathname
    assert.ok([...assets].every(path => path.startsWith(prefix) && !path.includes('/blog/blog/')))
    if (javaScriptEnabled) {
      for (const end of ['header.js', 'footer.js', 'deferred.js', 'async.js', 'jquery.min.js', 'notes.css',
        'marker.png', 'forecast.html', '.woff2', 'counter.mjs', 'interactivity/index.min.js']) {
        assert.ok([...assets].some(path => path.endsWith(end)), 'Resource not loaded: ' + end)
      }
    }
    return { ...observation, assets: [...assets].sort() }
  } finally {
    await context.close()
  }
}
