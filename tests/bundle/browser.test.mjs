import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' runs both files without native extensions and opens an unbundled URL', async t => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    console.log(engine.name(), browser.version())
    const page = await browser.newPage()
    const requests = []
    const errors = []
    const site = 'https://app.example/'
    // Supply the exact shipped HTML and JS bytes. Never depend on a browser
    // process being able to read a local checkout or contact the network.
    for (const name of ['standard', 'extensions']) {
      for (const path of [name + '.html', 'assets/' + name + '/app.js']) {
        const body = await readFile(new URL('../../examples/web/' + path, import.meta.url))
        const contentType = path.endsWith('.html') ? 'text/html' : 'text/javascript'
        await page.route(site + path, route => route.fulfill({ body, contentType }))
      }
    }
    page.on('request', request => requests.push(request.url()))
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(site + 'standard.html')
    const box = page.locator('body > div')
    assert.equal(await box.evaluate(el => el.offsetWidth), 300)
    await box.click()
    assert.equal(await box.evaluate(el => el.offsetWidth), 200)
    await page.goto(site + 'extensions.html')
    const button = page.getByRole('button', { name: 'Check extensions' })
    assert.equal(await button.count(), 1)
    assert.equal(await page.evaluate(() => globalThis.extensionResults), undefined)
    await button.click()
    const outcomes = await page.evaluate(() => globalThis.extensionResults)
    assert.deepEqual(Object.keys(outcomes), ['h1', 'h2', 'i', 'a'])
    for (const item of Object.values(outcomes)) assert.deepEqual(item, { status: 'unavailable', reason: 'unsupported' })
    assert(!requests.some(url => url.includes('domport.requires.json')))

    // An ordinary server document has no build step or manifest. W11 and S08
    // cover runtime networking and a live dynamic server separately.
    requests.length = 0
    const url = 'https://news.example/post/42'
    await page.route(url, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="en"><title>News</title><body><article>Server text</article>' +
        '<script>document.querySelector("article").dataset.path=location.pathname</script></body></html>',
    }))
    await page.goto(url)
    assert.equal(await page.locator('article').textContent(), 'Server text')
    assert.equal(await page.locator('article').getAttribute('data-path'), '/post/42')
    assert.equal(await page.evaluate(() => typeof globalThis.checkExtensions), 'undefined')
    assert.deepEqual(requests, [url])
    assert.deepEqual(errors, [])
  })
}
