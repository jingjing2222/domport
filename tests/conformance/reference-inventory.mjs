import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { withReferenceBrowsers } from '../harness/services.mjs'
import { git } from '../harness/log.mjs'
import { checkSubtests, verifyInventory } from './inventory.mjs'
import { pack262 } from './pack.mjs'
import { inputs, withServer } from './wpt/server.mjs'

// Independently enumerate the selected window cases. Reference failures
// remain explicit. A matching inventory alone says nothing about a pass.
const { values } = parseArgs({ options: { out: { type: 'string' }, sources: { type: 'string' },
  offline: { type: 'boolean', default: false } } })
const { out, sources, offline } = values
assert(isAbsolute(out) && isAbsolute(sources))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
const sha = git('rev-parse', 'HEAD')
const input = inputs(sources, offline)
const digests = {
  wpt: verifyInventory('wpt', JSON.stringify(input.hashes, null, 2) + '\n'),
  test262: verifyInventory('test262', JSON.stringify(pack262(sources, offline)))
}
mkdirSync(out, { mode: 0o700 })
const work = mkdtempSync(join(tmpdir(), 'domport-inventory-'))
try {
  const reports = await withServer(input, work, out, ({ cases }) =>
    withReferenceBrowsers(async (browser, engine) => {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' })
      const origin = new URL(cases[0].url).origin
      const denied = []
      try {
        await context.route('**/*', route => {
          if (new URL(route.request().url()).origin === origin) return route.continue()
          denied.push(route.request().resourceType())
          return route.abort()
        })
        await context.addInitScript({ path: 'tests/conformance/wpt/observe.js' })
        const page = await context.newPage()
        page.setDefaultTimeout(30_000)
        const rows = []
        for (const { path, url } of cases) {
          const response = await page.goto(url)
          assert.equal(response.status(), 200, path)
          await page.waitForFunction(() => window.__dp_wpt_complete)
          const data = JSON.parse(await page.evaluate(() => window.__dp_wpt_snapshot()))
          const row = { path, ...data }
          appendFileSync(join(out, engine + '.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 })
          assert(row.started && row.complete && row.harness.status === 0, path)
          rows.push(row)
        }
        assert.deepEqual(denied, [])
        const { count, hash } = checkSubtests(rows)
        const failed = rows.flatMap(row => row.subtests).filter(test => test.status !== 0).length
        return { engine: browser.version(), files: rows.length, count, hash, passed: count - failed, failed }
      } finally { await context.close() }
    }))
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.deepEqual(Object.keys(reports).sort(), ['chromium', 'webkit'])
  const result = { sha, digests, referenceOnly: true, acceptance: false, reports }
  writeFileSync(join(out, 'inventory.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(result)
} finally { rmSync(work, { recursive: true, force: true }) }
