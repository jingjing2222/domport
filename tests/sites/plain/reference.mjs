import assert from 'node:assert/strict'
import { earlyFrame } from './frame.mjs'
import { withPlainSite } from './site.mjs'

export async function verifyPlain(browser) {
  return withPlainSite(async site => {
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 412, height: 840 } })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      const urls = []
      page.on('request', req => urls.push(req.resourceType()))
      const home = await page.goto(site.url)
      assert.equal(home.status(), 200)
      assert.ok(!(await home.text()).includes('<script'))
      await page.getByRole('link', { name: 'Ridge' }).click()
      await page.waitForURL('**/paths/ridge.html')
      await page.getByRole('link', { name: 'Details' }).click()
      await page.waitForURL('**/ridge.html#detail')
      assert.equal(await page.locator('#detail').innerText(), 'Follow the fence.')
      await page.goBack()
      await page.goBack()
      assert.equal(page.url(), site.url)
      await page.goForward()
      assert.equal(page.url(), site.url + 'paths/ridge.html')
      await page.getByRole('link', { name: 'All walks' }).click()
      await page.getByRole('textbox', { name: 'Walk' }).fill('Ridge')
      const post = page.waitForResponse(r => r.request().method() === 'POST')
      await page.getByRole('button', { name: 'Save' }).click()
      assert.equal((await post).status(), 303)
      await page.waitForURL('**/saved')
      assert.equal(await page.locator('h1').innerText(), 'Saved')
      const stream = site.start()
      await page.goto(stream.url, { waitUntil: 'commit' })
      const early = page.locator('#early')
      await early.waitFor({ state: 'visible' })
      assert.equal(await early.innerText(), 'Clear skies • 맑음')
      assert.equal(await page.locator('#tail').count(), 0)
      const { frame, pixels } = await earlyFrame(page, [36, 113, 76])
      stream.release()
      await page.waitForLoadState('load')
      assert.equal(await page.locator('#tail').innerText(), 'Outlook updated')
      assert.ok(!urls.includes('script'))
      assert.deepEqual(stream.timeline.map(item => item.event), ['chunk', 'visible', 'eof'])
      return { frame, pixels, timeline: stream.timeline, requests: site.requests }
    } finally {
      await context.close()
    }
  })
}
