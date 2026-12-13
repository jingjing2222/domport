// Build on every invocation, even the restored control. Only the simulator
// created for this mutation run is eligible. Never select an attached phone.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'

const [suite, method] = process.argv.slice(2)
const { DOMPORT_MUTATION_SIM: id, DOMPORT_MUTATION_DERIVED: work,
  DOMPORT_MUTATION_RESULT: result } = process.env
assert.match(id, /^[A-F0-9-]{36}$/i)
assert(isAbsolute(work) && isAbsolute(result) && result.endsWith('.xcresult'))
assert.equal(suite, 'PaintOrderTests')
if (method !== undefined) assert.match(method, /^\w+\(\)$/)
const filter = 'DomportTests/' + suite + (method ? '/' + method : '')
const run = spawnSync('xcodebuild', [
  '-scheme', 'Domport', '-destination', 'platform=iOS Simulator,id=' + id,
  '-derivedDataPath', work, '-resultBundlePath', result, '-jobs', '2',
  '-parallel-testing-enabled', 'NO', '-only-testing:' + filter, 'test'
], { cwd: 'platforms/ios', stdio: 'inherit', timeout: 780000 })
if (run.error) throw run.error
assert(!run.signal)
process.exitCode = run.status
