import { withReferenceBrowsers } from '../harness/services.mjs'
import { collect } from './collect.mjs'

export function references(server, out, suite) {
  return withReferenceBrowsers(async (browser, engine) => collect(server, {
    engine, version: browser.version(),
    async open(url) {
      const page = await browser.newPage({ viewport: { width: 412, height: 840 } })
      try {
        await page.goto(url, { waitUntil: 'commit', timeout: 20_000 })
      } catch (error) {
        await page.close()
        throw error
      }
      return {
        async screenshot() {
          const previous = process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY
          process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = '1'
          try { return await page.screenshot({ timeout: 5000 }) }
          finally {
            if (previous === undefined) delete process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY
            else process.env.PW_TEST_SCREENSHOT_NO_FONTS_READY = previous
          }
        },
        close: () => page.close()
      }
    }
  }, out, suite))
}
