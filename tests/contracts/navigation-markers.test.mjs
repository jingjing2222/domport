import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { markers } from '../url/hosts/markers.mjs'

const id = '62C6C5A0-0010-4130-BB03-202B86227D35'
const nonce = 'ab'.repeat(16)
const serial = 'emulator-5554'

function session(t, options = {}) {
  const container = mkdtempSync(join(tmpdir(), 'domport-marker-'))
  t.after(() => rmSync(container, { recursive: true, force: true }))
  const documents = join(container, 'Documents')
  mkdirSync(documents)
  const writeTrace = value => writeFileSync(join(documents, 'navigation.json'),
    JSON.stringify([{ type: 'marker-session', nonce: value }]))
  writeTrace(nonce)
  const commands = []
  const execute = async (...args) => {
    commands.push(args)
    return { stdout: container + '\n' }
  }
  const run = markers({ platform: 'ios', nonce, target: () => id, execute, ...options })
  const marker = order => join(documents, 'slow-' + nonce + '-' + order)
  return { commands, run, marker, container, writeTrace }
}

test('navigation resolves its simulator before slow traffic and waits for each server arrival', async t => {
  const { commands, run, marker } = session(t)
  run.start()
  assert.equal(commands.length, 1)
  assert.deepEqual(commands[0].slice(0, 2), ['xcrun',
    ['simctl', 'get_app_container', id, 'dev.domport.playground', 'data']])
  assert(!existsSync(marker(1)) && !existsSync(marker(2)))
  await run.received()
  assert(existsSync(marker(1)) && !existsSync(marker(2)))
  await assert.rejects(run.finish(), assert.AssertionError)
  await run.received()
  await run.finish()
  assert(existsSync(marker(2)))
  assert.equal(commands.length, 1)
  assert.deepEqual(run.events.map(row => row.type),
    ['prepare', 'received', 'ready', 'released', 'received', 'released'])
  await assert.rejects(run.received(), assert.AssertionError)
  assert(!existsSync(marker(3)))
})

test('navigation retains discovery failures and rejects stale containers, devices and markers', async t => {
  let target = id
  const stale = session(t, { target: () => target })
  stale.run.start()
  target = '50C9C012-C9E4-402C-90C5-CFDBD917EB65'
  await assert.rejects(stale.run.received(), assert.AssertionError)
  assert(!existsSync(stale.marker(1)))
  const other = session(t)
  other.writeTrace('cd'.repeat(16))
  other.run.start()
  await assert.rejects(other.run.received(), /Wrong simulator app instance/)
  assert(!existsSync(other.marker(1)))
  const changed = session(t)
  changed.run.start()
  await changed.run.received()
  changed.writeTrace('cd'.repeat(16))
  await assert.rejects(changed.run.received(), /Wrong simulator app instance/)
  assert(!existsSync(changed.marker(2)))
  const reused = session(t)
  writeFileSync(reused.marker(1), '')
  reused.run.start()
  await assert.rejects(reused.run.received(), { code: 'EEXIST' })
  const unarmed = session(t)
  await assert.rejects(unarmed.run.received(), /Unexpected slow navigation/)
  assert.equal(unarmed.commands.length, 0)
  const lost = Object.assign(new Error('simctl timed out'), { signal: 'SIGTERM', killed: true })
  const timeout = session(t, { execute: () => Promise.reject(lost) })
  timeout.run.start()
  await assert.rejects(timeout.run.received(), e => e === lost)
  await assert.rejects(timeout.run.finish(), e => e === lost)
  assert.equal(timeout.run.events.at(-1).type, 'failed')
  assert.equal(timeout.run.events.at(-1).killed, true)
  assert(!existsSync(timeout.marker(1)))
})

test('navigation markers address only the selected emulator and current run', async t => {
  const options = { platform: 'android', serial, target: () => serial }
  const { run, commands } = session(t, options)
  run.start()
  assert.equal(commands.length, 0)
  await run.received()
  await run.received()
  await run.finish()
  assert.deepEqual(commands.map(row => row.slice(0, 2)), [1, 2].map(order =>
    ['adb', ['-s', serial, 'shell', 'run-as', 'dev.domport.urlprobe', 'touch',
      'files/slow-' + nonce + '-' + order]]))
  for (const wrong of ['emulator-5556', 'usb']) {
    const mismatch = session(t, { ...options, target: () => wrong })
    mismatch.run.start()
    await assert.rejects(mismatch.run.received(), assert.AssertionError)
    assert.equal(mismatch.commands.length, 0)
  }
})
