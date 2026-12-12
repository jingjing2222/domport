import test from 'node:test'
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, generate } from '../../packages/codegen/src/webidl/index.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const input = 'packages/codegen/src/webidl/dom.webidl'
const read = name => readFileSync(join(root, name), 'utf8')
const declaration = read(input)
const source = read('crates/domport-runtime/src/web/idl.js')

test('regeneration is deterministic and catches missing, edited or surplus output', t => {
  const repeated = compile(declaration)
  assert.deepEqual(compile(declaration), repeated)
  for (const [key, value] of repeated) assert.equal(value, read('generated/webidl/' + key))
  const temp = mkdtempSync(join(tmpdir(), 'domport-idl-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  mkdirSync(join(temp, input, '..'), { recursive: true })
  writeFileSync(join(temp, input), declaration)
  const check = () => generate({root:temp, check:true})
  assert.throws(check, /Outdated/)
  generate({root:temp})
  check()
  const output = join(temp, 'generated/webidl')
  const generated = join(output, 'bindings.js')
  writeFileSync(generated, 'edited')
  assert.throws(check, /Outdated/)
  assert.equal(readFileSync(generated, 'utf8'), 'edited')
  generate({root:temp})
  check()
  writeFileSync(join(output, 'extra.js'), 'extra')
  assert.throws(check, /Unexpected generated output/)
})

test('generated invocations cover declared interfaces, inheritance, mixins, constructors and overloads', () => {
  const generated = compile(declaration)
  const inventory = JSON.parse(generated.get('inventory.json'))
  const seen = []
  runInContext(generated.get('bindings.js'), createContext({}))(() => (name, parent) => {
    const entry = { name, parent, attributes: [], operations: [] }
    seen.push(entry)
    return {
      attribute(key) { entry.attributes.push(key) },
      operation(key, signatures) {
        entry.operations.push(key)
        if (name === 'Element' && key === 'scrollTo') assert.equal(signatures.length, 2)
      },
      construct() { entry.operations.push('constructor') }
    }
  })
  assert.deepEqual(seen, inventory.interfaces)
  assert.equal(seen.find(x=>x.name === 'Text').parent, 'CharacterData')
  for (const name of ['Document','DocumentFragment','Element']) {
    assert.ok(seen.find(i=>i.name === name).operations.includes('querySelectorAll'))
  }
  assert.doesNotMatch(generated.get('bindings.js'), /eval\(|new Function|__dp_/)
})

test('invalid or unsupported Web IDL always diagnoses the source', () => {
  const cases = [
    '[Exposed=Window] interface Missing { undefined foo(; };',
    '[Exposed=Window] interface Unknown { undefined foo(Missing value); };',
    '[Exposed=Window] interface Unsupported { static undefined f(); };',
    '[Exposed=Window] interface A { readonly attribute boolean x; readonly attribute boolean x; };',
    '[Exposed=Window] interface Bad : Missing {};',
    '[Exposed=Window] interface A {}; A includes Unknown;',
    'interface mixin B {}; A includes B;',
    '[Exposed=Worker] interface A {};',
    '[Exposed=Window] interface A { [Forged] undefined f(); };',
    '[Exposed=Window] interface A { undefined f([Clamp] DOMString x); };',
    '[Exposed=Window] interface A { undefined f(long x); undefined f(long y); };',
  ]
  for (const text of cases) {
    assert.throws(() => compile(text), e => e.code === 'DP201' && e.file === input && e.line >= 1, text)
  }
})

test('generated conversions execute in a fresh realm with no application globals', () => {
  const idl = `
    dictionary Options { DOMString z; boolean a = true; };
    [Exposed=Window] interface Sample {
      constructor();
      undefined capture([Clamp] octet value, [EnforceRange] short small, USVString text, ByteString bytes, optional Options options = {});
    };
  `
  const context = createContext({})
  runInContext('globalThis.Sample = class Sample { capture(...args) { this.values = args } }', context)
  const factory = runInContext(source, context)({ brands: {} })
  const generated = runInContext(compile(idl).get('bindings.js'), context)
  generated(factory)
  assert.equal(runInContext(`
    const a = new Sample(), order = []
    a.capture(254.5, -2.8, '\\ud800', 'A', { get z(){ order.push('z'); return 7 }, get a(){ order.push('a'); return 1 } })
    JSON.stringify([a.values,order])
  `, context), '[[254,-2,"�","A",{"a":true,"z":"7"}],["a","z"]]')
  assert.equal(runInContext("a.capture(257, 0, 'ok','B'); a.values[0]", context), 255)
  assert.throws(() => runInContext("a.capture(0, 32768, '', '')", context), /short in range/)
  assert.throws(() => runInContext("a.capture(0, 0, '', '한')", context), /ByteString/)
  assert.throws(() => runInContext('a.capture()', context), /required arguments/)
  const absent = createContext({})
  assert.throws(() => runInContext(compile(idl).get('bindings.js'), absent)(runInContext(source, absent)({brands:{}})), /Missing Web IDL interface/)
})
