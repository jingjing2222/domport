import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { compileFunction, createContext, runInContext } from 'node:vm'
import { join } from 'node:path'
import { contents, fixture, root } from './helpers.mjs'
import { compile } from '../../../packages/codegen/src/native/index.mjs'

const grantList = JSON.parse(contents('generated/extensions/grants.json')).bindings
const slots = grantList.map(g => g.slot)
const client = join(root, 'packages/client/index.js')
const options = {
  bundle: true, platform: 'browser', format: 'iife', globalName: 'Example',
  target: 'es2022', write: false, minify: true, logLevel: 'silent',
  alias: {
    '@domport/haptics': join(root, 'packages/haptics/index.js'),
    '@domport/ios/probe': join(root, 'packages/ios/probe.js'),
    '@domport/android/probe': join(root, 'packages/android/probe.js'),
    '@domport/client': client,
  },
}
const source = buildSync({ ...options, entryPoints: [join(root, 'contracts/fixtures/extensions.ts')] }).outputFiles[0].text
const unsupported = { status: 'unavailable', reason: 'unsupported' }
const plain = value => structuredClone(value)
const bind = (call, supported = () => true) => Object.assign(call, { isSupported: supported })

test('ESM import never touches a native slot and absent hosts stay usable', async t => {
  let access = 0
  for (const slot of slots) Object.defineProperty(globalThis, slot, {
    get() { access++; throw Error('premature access') }, configurable: true,
  })
  const cleanup = () => { for (const slot of slots) delete globalThis[slot] }
  t.after(cleanup)
  const [{ haptics }, ios, android] = await Promise.all([
    import('../../../packages/haptics/index.js'),
    import('../../../packages/ios/probe.js'),
    import('../../../packages/android/probe.js'),
  ])
  assert.equal(access, 0)
  cleanup()
  for (const method of [haptics.selectionChanged, ios.probe.ping, android.probe.ping]) {
    assert.equal(method.isSupported(), false)
    assert.deepEqual(await method(), unsupported)
    await assert.rejects(method('extra'), TypeError)
  }
})

test('minified browser IIFE imports safely with no host privileges', async () => {
  const sandbox = createContext({})
  runInContext(source, sandbox)
  const actual = plain(await sandbox.Example.checkExtensions())
  assert.deepEqual(actual, { h1: unsupported, h2: unsupported, i: unsupported, a: unsupported })
  assert.doesNotMatch(source, /Platform\.OS|userAgent|JSON\.(?:parse|stringify)/)
})

test('the same IIFE gets distinct lexical grants per document with no global dispatcher or platform checks', async () => {
  for (const os of ['ios', 'android']) {
    const count = { haptic: 0, probe: 0, support: 0 }
    const context = createContext({})
    const evaluate = compileFunction(source + '\nreturn Example', slots, { parsingContext: context })
    const haptic = bind(() => {
      count.haptic++
      return Promise.resolve({ status: 'ok', value: undefined })
    }, () => { count.support++; return true })
    const probe = bind(async () => {
      count.probe++
      return { status: 'ok', value: os }
    })
    const app = evaluate(os === 'android' ? probe : undefined, haptic, os === 'ios' ? probe : undefined)
    assert.deepEqual(count, { haptic: 0, probe: 0, support: 0 })
    assert.deepEqual(Object.keys(context), [])
    const result = plain(await app.checkExtensions())
    assert.deepEqual(count, { haptic: 2, probe: 1, support: 0 })
    for (const key of ['h1', 'h2']) assert.deepEqual(result[key], { status: 'ok', value: undefined })
    assert.deepEqual(os === 'ios' ? result.i : result.a, { status: 'ok', value: os })
    assert.deepEqual(os === 'ios' ? result.a : result.i, unsupported)
    const replacement = evaluate()
    assert.deepEqual(plain(await replacement.checkExtensions()), { h1: unsupported, h2: unsupported, i: unsupported, a: unsupported })
    assert.equal(count.haptic, 2)
  }
})

test('availability queries never dispatch, and permission is rechecked at invocation', async () => {
  const code = buildSync({ ...options, entryPoints: [join(root, 'packages/haptics/index.js')] }).outputFiles[0].text
  const evaluate = compileFunction(code + '\nreturn Example.haptics.selectionChanged', slots)
  const incompatible = evaluate(undefined, () => {})
  assert.equal(incompatible.isSupported(), false)
  assert.deepEqual(await incompatible(), { status: 'unavailable', reason: 'incompatible' })
  let calls = 0, support = 0, active = true
  const responses = [
    { status: 'denied', reason: 'policy' },
    { status: 'denied', reason: 'permission' },
    { status: 'cancelled' },
    { status: 'failed', code: 'test.declined' },
    { status: 'unavailable', reason: 'incompatible' },
    { status: 'unavailable', reason: 'unsupported' },
  ]
  const fn = evaluate(undefined, bind(async () => {
    if (!active) throw Error('sensitive native error details')
    return responses[calls++]
  }, () => { support++; return active }))
  assert(fn.isSupported())
  assert.equal(calls, 0)
  for (const expected of responses) assert.deepEqual(await fn(), expected)
  assert.equal(calls, responses.length)
  assert.equal(support, 1)
  active = false
  assert.equal(fn.isSupported(), false)
  assert.deepEqual(await fn(), { status: 'failed', code: 'domport.native_call' })
  for (const invalid of [null, { status: 'ok', value: 1 }, { status: 'failed', code: 'private details!' }]) {
    assert.deepEqual(await evaluate(undefined, bind(() => invalid))(), { status: 'failed', code: 'domport.invalid_result' })
  }
})

test('encoded record inputs and native responses honor finite numbers, enums, UTF-16, optional fields and null', async () => {
  const { contracts, outputs } = compile([fixture()])
  const code = buildSync({ ...options, stdin: {
    contents: outputs.get('packages/fixtures/round-trip.js'), loader: 'js', resolveDir: root,
  } }).outputFiles[0].text
  const evaluate = compileFunction(code + '\nreturn Example.roundTrip', contracts[0].methods.map(m => m.slot))
  let calls = 0
  const app = evaluate(bind(value => { calls++; return { status: 'ok', value } }),
    bind(() => ({ status: 'ok', value: Infinity })))
  const record = {
    id: '9007199254740993', phase: '승인', enabled: true, scores: [42, null, -0], special: null,
    records: [{ code: '한글 🪷', count: -123.5 }],
  }
  for (const value of [record, { ...record, note: null }, { ...record, note: 'memo', labels: [] }]) {
    assert.deepEqual(await app.echo(value), { status: 'ok', value })
  }
  for (const change of [
    { enabled: 1 }, { extra: 1 }, { scores: [NaN] }, { scores: [Infinity] }, { scores: Array(1) },
    { special: undefined }, { phase: 'absent' }, { id: 11 }, { note: undefined }, { records: [{ code: 'x' }] },
  ]) await assert.rejects(app.echo({ ...record, ...change }), TypeError)
  let getterCalls = 0
  await assert.rejects(app.echo({ ...record, get note() { getterCalls++; return 'x' } }), TypeError)
  assert.equal(getterCalls, 0)
  assert.equal(calls, 3)
  assert.deepEqual(await app.measure('fee', true), { status: 'failed', code: 'domport.invalid_result' })
  const malformed = evaluate(bind(() => ({ status: 'ok', value: { ...record, phase: 'bad' } })))
  assert.deepEqual(await malformed.echo(record), { status: 'failed', code: 'domport.invalid_result' })
})
