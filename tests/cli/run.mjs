import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { json, root, readRows, text } from '../../examples/rn/native.mjs'
import { validate } from '../../packages/cli/results.js'
import { validateObservation } from '../harness/evidence.mjs'
import { fresh } from './fresh.mjs'
import { checkDeployment } from './deployment.mjs'

const { values:{ stage, platform, sha, out } } = parseArgs({ options:Object.fromEntries(
  ['stage','platform','sha','out','base','head'].map(field => [field, { type:'string' }])) })
assert.ok(['fast','integration','w13','candidate','main'].includes(stage))
assert.ok(['ios','android'].includes(platform))
assert.ok(isAbsolute(out) && !existsSync(out))
assert.equal(sha, text('git','rev-parse','HEAD'))
assert.equal(text('git','status','--porcelain','--untracked-files=no'), '')

function rejectAlteredEvidence(metadata) {
  const work = mkdtempSync(join(tmpdir(), 'domport-rn-negative-'))
  try {
    const rows = readRows(readFileSync(join(out, 'trace.jsonl')))
    for (const key of ['1-before','1-after','2-before','2-after','closed']) {
      writeFileSync(join(work, key + '.png'), readFileSync(join(out, key + '.png')))
    }
    const write = data => writeFileSync(join(work,'trace.jsonl'), data.map(v => JSON.stringify(v) + '\n').join(''))
    for (const type of ['tap','ack','loaded','mount','removed','closed']) {
      write(rows.filter(e => e.type !== type))
      assert.throws(() => validate(work, metadata), 'Expected missing ' + type + ' to fail')
    }
    write(rows.map(e => e.type === 'frame' && e.revision === 2 ? { ...e, identity:'stale' } : e))
    assert.throws(() => validate(work, metadata))
    write(rows)
    writeFileSync(join(work,'1-after.png'), readFileSync(join(out,'1-before.png')))
    assert.throws(() => validate(work, metadata), /Composited pixels/)
  } finally { rmSync(work, { recursive:true, force:true }) }
}

try {
  execFileSync(process.execPath, ['--test','tests/cli/commands.test.mjs'], { cwd:root, stdio:'inherit' })
  if (existsSync(join(root, 'packages/ota/index.js'))) await checkDeployment()
  const generated = fresh(sha)
  execFileSync('pnpm', ['--dir','examples/rn','exec','domport','run','--example','standard',
    '--target',platform,'--output',out], {
    cwd:root, stdio:'inherit', timeout:30 * 60 * 1000, env:{ ...process.env, DOMPORT_TEST_STAGE:stage }
  })
  const report = JSON.parse(readFileSync(join(out, 'observations.json')))
  const { metadata, verified } = report
  assert.equal(metadata.sha, sha)
  assert.equal(metadata.stage, stage)
  assert.equal(metadata.platform, platform)
  assert.equal(metadata.standard, true)
  assert.equal(metadata.bundleSha256, generated.bundleSha256)
  assert.deepEqual(verified, validate(out, metadata))
  for (const event of verified.observations) {
    validateObservation(event, { ...metadata, adapter:'rn-' + platform })
  }
  rejectAlteredEvidence(metadata)
  assert.equal(text('git','status','--porcelain','--untracked-files=no'), '')
  json(join(out,'observations.json'), { ...report, generated, negativeChecks:8 })
  console.log('PASS', platform, metadata.bundleSha256, verified.sequence)
} catch (error) {
  mkdirSync(out, { recursive:true })
  writeFileSync(join(out,'failure.log'), String(error.stack ?? error))
  json(join(out,'result.json'), { sha, status:'FAIL', evidence:'failure.log' })
  throw error
}
