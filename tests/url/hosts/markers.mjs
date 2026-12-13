import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

// Start discovery on the first real navigation, not on the critical path
// between arrival of /slow and cancellation. Neither a START message nor a
// pre-existing file from an earlier app instance can release the test.
export function markers({ platform, nonce, target, serial, execute = promisify(execFile) }) {
  assert(['android', 'ios'].includes(platform))
  assert.match(nonce, /^[a-f0-9]{32}$/)
  const events = []
  const record = (type, details = {}) =>
    events.push({ type, timeNs: String(process.hrtime.bigint()), ...details })
  let ready, failure, arrivals = 0
  function fail(error) {
    failure ??= error
    record('failed', { code: error.code, signal: error.signal, killed: error.killed === true })
  }
  function checkSession(documents) {
    const trace = JSON.parse(readFileSync(join(documents, 'navigation.json'), 'utf8'))
    assert(trace.some(row => row.type === 'marker-session' && row.nonce === nonce),
      'Wrong simulator app instance')
  }
  async function prepare() {
    const device = target()
    if (platform === 'android') {
      assert.match(device, /^emulator-\d+$/)
      assert.equal(device, serial)
      return { device }
    }
    assert.match(device, /^[A-F0-9-]{36}$/i)
    const { stdout } = await execute('xcrun', ['simctl', 'get_app_container', device,
      'dev.domport.playground', 'data'], { timeout: 30000 })
    const documents = join(stdout.trim(), 'Documents')
    assert(isAbsolute(documents))
    checkSession(documents)
    return { device, documents }
  }
  function start() {
    if (ready) {
      fail(new Error('Duplicate initial navigation'))
      return
    }
    record('prepare')
    ready = prepare().then(value => { record('ready'); return value }, fail)
  }
  async function received() {
    const order = ++arrivals
    record('received', { order })
    try {
      assert(ready && order <= 2, 'Unexpected slow navigation')
      const destination = await ready
      if (failure) throw failure
      const { device, documents } = destination
      assert.equal(target(), device)
      const name = 'slow-' + nonce + '-' + order
      if (platform === 'ios') {
        checkSession(documents)
        writeFileSync(join(documents, name), '', { flag: 'wx' })
      } else {
        await execute('adb', ['-s', device, 'shell', 'run-as', 'dev.domport.urlprobe',
          'touch', 'files/' + name], { timeout: 8000 })
      }
      record('released', { order })
    } catch (error) {
      if (!failure) fail(error)
      throw error
    }
  }
  async function finish() {
    await ready
    if (failure) throw failure
    assert.equal(arrivals, 2, 'Each cancelled navigation must reach the server')
    assert.deepEqual(events.filter(row => row.type === 'released').map(row => row.order), [1, 2])
  }
  return { start, received, finish, events }
}
