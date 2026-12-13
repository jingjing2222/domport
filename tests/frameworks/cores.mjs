import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { names } from '../../examples/frameworks/build.mjs'
import { checkSnapshots } from './checks.mjs'

const root = process.argv[2]
const read = file => readFileSync(join(root,file),'utf8')
const observations = JSON.parse(read('references/references.json'))
const hashes = JSON.parse(read('references/assets/assets.json'))
const results = {}
for (const platform of ['ios','android']) {
  const log = read(platform+'.log')
  for (const [kind, minimum] of [['document',4 << 20],['worker',2 << 20]]) {
    const actual = Number(log.match(new RegExp('native stack '+kind+' ([0-9]+)'))?.[1])
    assert(actual >= minimum, platform + ' ' + kind + ' stack ' + actual)
  }
  assert.match(log, /document and worker recursion stopped; both recovered/)
  const rows = read(platform+'.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(rows.length, names.length)
  for (const [index, name] of names.entries()) {
    const fixture = { ...JSON.parse(read('references/assets/'+name+'.json')), ...hashes[name] }
    checkSnapshots(rows[index], fixture, observations)
    console.log('PASS', platform, 'VM', name, fixture.digest)
  }
  results[platform] = rows
}
assert.deepEqual(results.android,results.ios)
