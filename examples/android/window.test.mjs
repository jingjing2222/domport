import assert from 'node:assert/strict'
import test from 'node:test'
import { foreground, wakeEmulator } from './window.mjs'

test('foreground waits for a complete fresh hierarchy and sends no input', async () => {
  const snapshots = [
    '<?xml?><hierarchy><node package="launcher"/></hierarchy>',
    '<?xml?><hierarchy><node package="example"/>',
    '<?xml?><hierarchy><node package="example"/></hierarchy>',
  ]
  const calls = []
  const saved = new Map()
  const net = (...args) => {
    calls.push(args.join(' '))
    if (args[0] === 'exec-out') return snapshots.shift()
  }
  const final = snapshots.at(-1)
  assert.equal(await foreground(net, 'example', 'dump.xml', (k,v) => saved.set(k,v), 'mounted'), final)
  assert.equal(saved.get('mounted.xml'), final)
  assert.deepEqual(calls, Array(3).fill([
    'shell rm -f dump.xml',
    'shell uiautomator dump dump.xml',
    'exec-out cat dump.xml',
  ]).flat())
})

test('physical devices are never unlocked by a replay', () => {
  const calls = []
  assert.throws(() => wakeEmulator((...a) => { calls.push(a); return '0' }), /test emulator/)
  assert.deepEqual(calls, [['shell', 'getprop', 'ro.kernel.qemu']])
})
