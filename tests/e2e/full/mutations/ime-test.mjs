// Exercise the installed Android editor on the pinned emulator. Failures
// outside the exact composition checkpoint must never count as a kill.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { runAndroid } from '../../../ime/android/run.mjs'
import { checkEditorTrace } from '../../../ime/verify.mjs'
import { verifyRollover } from './ime-evidence.mjs'

const sha = execFileSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim()
const out = process.env.DOMPORT_MUTATION_IME
const source = 'tests/ime/assets/fixture.js'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('an expired Android connection cannot disturb the next Korean composition', async () => {
  let proof
  try {
    if (!isAbsolute(out) || existsSync(out)) throw new Error('Expected a fresh IME output directory')
    if (!/^emulator-\d+$/.test(process.env.ANDROID_SERIAL ?? '')) throw new Error('Emulator only')
    const fixture = digest(readFileSync(source))
    let error
    try {
      await runAndroid({out,sha,stage:'w13',platform:'android',source,
        verify: trace => checkEditorTrace(trace,{sha,digest:fixture,platform:'android'})})
    } catch (caught) { error = caught }
    const apk='examples/android/build/outputs/apk/debug/playground-debug.apk'
    const names=execFileSync('unzip',['-Z1',apk],{encoding:'utf8'}).split('\n')
      .filter(n=>/^classes\d*\.dex$/.test(n)).sort()
    const code=names.map(name=>[name,digest(execFileSync('unzip',['-p',apk,name],{maxBuffer:128<<20}))])
    const build={sha,fixture,apk:digest(readFileSync(apk)),code}
    writeFileSync(join(out,'build.json'),JSON.stringify(build)+'\n')
    proof = verifyRollover(out,sha,fixture)
    if (error && (error.code!=='ERR_ASSERTION' || error.actual!=='operation rejected at 11')) throw error
    if (Boolean(error)!==proof.failed) throw new Error('Unexpected native test termination')
  } catch (error) {
    throw new Error('Unusable Android execution: '+error.message, {cause:error})
  }
  // All remaining differences are in the retained connection's actual
  // responses or in the new connection's composition and cursor.
  assert.deepEqual(proof.actual, proof.expected)
})
