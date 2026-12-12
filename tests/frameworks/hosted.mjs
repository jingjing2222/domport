import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium,webkit } from 'playwright'
import { withReferenceBrowsers } from '../harness/services.mjs'
import { runFrameworks } from './driver.mjs'
import { save } from './references.mjs'

// This development lane compares real engines available on the runner.
// macOS keeps the pinned binary check. Linux uses the lockfile Playwright
// builds. Neither route can mint a candidate or default-branch receipt.
async function developmentBrowsers(use) {
  if (process.platform==='darwin') return withReferenceBrowsers(use)
  assert.equal(process.platform,'linux')
  const results={}
  for (const engine of [chromium,webkit]) {
    const browser=await engine.launch({headless:true,timeout:30_000})
    try {
      assert.match(browser.version(),/^\d+\./)
      results[engine.name()]=await use(browser,engine.name())
    } finally { await browser.close() }
  }
  return results
}

const {out,stage,platform,sha}=await runFrameworks(developmentBrowsers)
assert.equal(stage,'integration')
const read=name=>JSON.parse(readFileSync(join(out,name)))
const result=read('result.json')
assert.equal(result.status,'PASS')
assert.equal(result.sha,sha)
const observed=read(result.evidence)
assert.deepEqual([observed.sha,observed.stage,observed.platform],[sha,stage,platform])
assert.deepEqual(Object.keys(observed.traces).sort(),
  ['react-client','react-hydrate','vue-client','vue-hydrate'])
const scope={stage,platform,smoke:true,acceptance:false,role:'framework-development'}
save(join(out,'development.json'),{...scope,...observed})
save(join(out,'result.json'),{...result,...scope,evidence:'development.json'})
