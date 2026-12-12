import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { openSync, closeSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { identity } from '../../ota/pack/fixture.mjs'
import { pins, sources } from '../sources.mjs'

export const digest = data => createHash('sha256').update(data).digest('hex')
const wrapper = path => path.replace(/\.window\.js$/, '.window.html')
export function inputs(parent, offline = false) {
  const source = sources('wpt', parent, offline)
  const hashes = {}
  // Hash all sparse support files, including the executable server and all
  // transitive imports. Reject any discrepancy with the verified Git blobs.
  const index = execFileSync('git', ['ls-files', '-t', '-s', '-z'], {
    cwd: source.dir, encoding: 'utf8', maxBuffer: 64 << 20
  })
  for (const row of index.split('\0')) {
    if (!row.startsWith('H ')) continue
    const [meta, path] = row.split('\t')
    const [, mode, oid] = meta.split(' ')
    assert.match(mode, /^100(644|755)$/)
    const bytes = readFileSync(join(source.dir, path))
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    assert.equal(blob, oid, 'Changed pinned input '+path)
    hashes[path] = digest(bytes)
  }
  for (const path of [...pins.wpt.mandatory, 'resources/testharness.js',
    'resources/testharnessreport.js', 'tools/serve/serve.py', 'tools/wptserve/wptserve/server.py']) {
    assert.ok(hashes[path], 'Missing pinned resource '+path)
  }
  return {...source, hashes}
}

export async function withServer(input, work, out, run) {
  const {ca} = await identity(work)
  const routes = Object.keys(input.hashes).filter(p => !p.startsWith('tools/'))
    .flatMap(p => p.endsWith('.window.js') ? ['/'+p, '/'+wrapper(p)] : ['/'+p])
  writeFileSync(join(work,'routes.json'), JSON.stringify(routes))
  writeFileSync(join(out,'inputs.json'), JSON.stringify(input.hashes,null,2)+'\n')
  const log = openSync(join(out,'server.log'),'wx')
  const process = spawn('python3', ['-B', '-S', fileURLToPath(new URL('server.py', import.meta.url)),
    input.dir, work, join(out,'https.jsonl'), '127.0.0.1'], {stdio:['pipe','pipe',log]})
  closeSync(log)
  const stopped = once(process, 'exit')
  const lines = createInterface({input: process.stdout})
  try {
    const first = await Promise.race([once(lines,'line'), stopped.then(() => {
      throw Error('WPT server exited before startup. See server.log')
    })])
    const {port} = JSON.parse(first[0])
    assert.ok(Number.isInteger(port) && port>0 && port<65536)
    const base = 'https://127.0.0.1:'+port+'/'
    const cases = pins.wpt.mandatory.map(path => ({path, hash:input.hashes[path], url:base+wrapper(path)}))
    assert.equal(cases.length,pins.wpt.mandatoryVariants)
    return await run({port,ca:ca.toString(),cases,commit:input.commit,tree:input.tree})
  } finally {
    process.stdin.end()
    const [exit] = await stopped
    lines.close()
    assert.equal(exit,0,'Pinned WPT server did not shut down cleanly')
  }
}
