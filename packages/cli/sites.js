import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { digest, root, text } from '../../examples/rn/native.mjs'

const matrix = JSON.parse(readFileSync(join(root, 'contracts/matrix/applications.json')))
const driver = 'tests/e2e/remote/run.mjs'
const stages = new Set(['integration', 'w13', ...matrix.stages])

export function siteRequest({ target, output, stage = 'integration', sha, paired = false }) {
  assert.ok(matrix.platforms.includes(target), 'Use --target ios or --target android')
  assert.ok(output?.trim(), 'Missing --output')
  assert.ok(stages.has(stage), 'Unknown site verification stage')
  if (stage !== 'integration' || sha !== undefined) assert.match(sha, /^[a-f0-9]{40}$/, 'Expected --sha with the exact commit')
  assert.equal(typeof paired, 'boolean')
  return { command: 'sites', target, output: resolve(output), stage, sha, paired: paired || stage !== 'integration' }
}

// Keep the public command on the exact S08 path. The native fixture owns its
// test CA, network profiles, physical taps and evidence. The CLI has no URL,
// trust-root, JavaScript or alternate runner inputs for this command.
export function sites(request) {
  const { target, output, stage, sha: expected, paired } = siteRequest(request)
  const sha = text('git', 'rev-parse', 'HEAD')
  if (expected !== undefined) assert.equal(sha, expected, 'The site command requires the selected commit')
  assert.ok(!existsSync(output), 'Use a fresh output directory')
  assert.ok(existsSync(join(root, driver)), 'The integrated S08 URL suite is unavailable in this checkout')
  const args = [driver, '--stage', stage, '--platform', target, '--sha', sha, '--out', output]
  if (paired) args.push('--paired')
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  assert.equal(text('git', 'rev-parse', 'HEAD'), sha)
  const resultBytes = readFileSync(join(output, 'result.json'))
  const result = JSON.parse(resultBytes)
  assert.equal(result.status, 'PASS')
  assert.equal(result.evidence, 'observations.json')
  assert.deepEqual([result.sha, result.stage, result.platform, result.smoke], [sha, stage, target, false])
  const observationBytes = readFileSync(join(output, result.evidence))
  const data = JSON.parse(observationBytes)
  assert.deepEqual([data.sha, data.stage, data.platform, data.smoke], [sha, stage, target, false])
  assert.equal(Boolean(data.endpoints), paired)
  assert.equal(data.wordpress.length, matrix.wordpressCases.length * 4)
  assert.equal(data.counters.length, 8)
  assert.equal(data.plain.length, 2)
  const receipt = { protocol: 1, command: 'sites', platform: target, sha, stage, paired, driver,
    cliSHA256: digest(readFileSync(join(root, 'packages/cli/sites.js'))),
    driverSHA256: digest(readFileSync(join(root, driver))),
    resultSHA256: digest(resultBytes), evidenceSHA256: digest(observationBytes) }
  writeFileSync(join(output, 'sites-cli.json'), JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 })
  return { status: result.status, platform: target, stage, sha, paired, evidence: join(output, 'sites-cli.json') }
}
