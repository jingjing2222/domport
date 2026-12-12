import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { artifact, fullStages, matrix } from '../../tests/harness/evidence.mjs'
import { inventory, verifyPaired } from '../../tests/harness/capture.mjs'
import { git } from '../../tests/harness/log.mjs'

// Read the code under test from the real checkout and the captures as data.
// No upload or remote access, even when generating an optional branch manifest.
const { values: args } = parseArgs({ strict: true,
  options: Object.fromEntries(['stage', 'sha', 'base', 'head', 'ios', 'android', 'index', 'capture']
    .map(key => [key, { type: 'string' }])) })
assert.ok(fullStages.includes(args.stage), 'Specify the exact operation stage')
assert.match(args.sha ?? '', /^[a-f0-9]{40}$/)
assert.equal(git('rev-parse', 'HEAD'), args.sha, 'Check out the tested code before auditing its evidence')
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked files')
const expected = { stage: args.stage, sha: args.sha, tree: git('rev-parse', 'HEAD^{tree}') }
if (args.stage === 'candidate') {
  for (const field of ['base', 'head']) {
    assert.match(args[field] ?? '', /^[a-f0-9]{40}$/)
    expected[field] = args[field]
    git('merge-base', '--is-ancestor', args[field], args.sha)
  }
} else assert.ok(!args.base && !args.head, 'Only candidate checks have parents')

const input = args.index ?? args.capture
assert.ok(!(args.index && args.capture) && !(input && (args.ios || args.android)))
const locations = {}
const manifest = { format: 1, ...expected, files: {} }
for (const platform of matrix.platforms) {
  locations[platform] = input ? join(input, platform) : args[platform]
  if (input) manifest.files[platform] = inventory(locations[platform])
}
if (args.capture) assert.deepEqual(JSON.parse(artifact(input, 'manifest.json')), manifest,
  'Capture manifest mismatch')
verifyPaired(locations, expected)
// Resolve product validators only after the capture passes the structural
// checks. Import code from this revision, never from the capture tree.
const { reviewPair } = await import('../../tests/e2e/full/review.mjs')
await reviewPair(locations, expected)
if (args.index) writeFileSync(join(input, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 })
console.log(args.stage, args.sha, 'validated 26 platform results, 12 WordPress cases and 24 live/replay runs')
console.log('Inspect underlying records and actual approvals before merging.')
