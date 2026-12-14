import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { bundle, validateRequirements } from '../../examples/web/bundle.mjs'
import { provides } from '../../packages/codegen/src/native/registration.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const src = path => join(root, path)
const standard = src('contracts/fixtures/render.js')
const extensions = src('examples/web/extensions.ts')
const catalog = JSON.parse(await readFile(src('generated/extensions/capability.json')))
const haptic = catalog.contracts.find(c => c.id === 'domport.haptics')
const slot = haptic.methods[0].slot
const registered = ['ios', 'android'].map(target => provides(catalog, target, [slot]))

test('classic script preserves the P00 bytes with no dependencies and no grants', async () => {
  const app = await bundle(standard, { classic: true })
  assert.deepEqual(app.inputs, ['contracts/fixtures/render.js'])
  assert.deepEqual(app.code, await readFile(standard))
  assert.deepEqual(app.requirements, { format: 1, features: [] })
  assert.deepEqual(app.code, await readFile(src('examples/web/assets/standard/app.js')))
})

test('both OS imports survive the single browser build without environment checks', async () => {
  const app = await bundle(extensions)
  for (const source of ['packages/haptics/index.js', 'packages/ios/probe.js', 'packages/android/probe.js']) {
    assert(app.inputs.includes(source))
  }
  const imports = []
  for (const path of ['examples/web/extensions.ts', 'contracts/fixtures/extensions.ts']) {
    const source = ts.createSourceFile(path, await readFile(src(path), 'utf8'), ts.ScriptTarget.Latest)
    for (const item of source.statements) {
      if (ts.isImportDeclaration(item)) imports.push(item.moduleSpecifier.text)
    }
    function visit(node) {
      assert(!ts.isIfStatement(node) && !ts.isSwitchStatement(node) && !ts.isConditionalExpression(node))
      assert(!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  assert(imports.includes('@domport/ios/probe') && imports.includes('@domport/android/probe'))
  const js = Buffer.from(app.code)
  assert.doesNotMatch(js.toString(), /Platform\.OS|navigator\.|userAgent|process\.platform|import\s*\(/)
  assert.deepEqual(js, await readFile(src('examples/web/assets/extensions/app.js')))
  assert.deepEqual(app.manifest, await readFile(src('examples/web/assets/extensions/domport.requires.json')))
  assert.deepEqual(app.requirements.features, catalog.contracts.map(c => ({
    id: c.id, major: c.major, minMinor: c.minor, methods: [1], required: false,
  })))
})

test('required features need a linked and compatible method on each target', async () => {
  const required = [haptic.id]
  const app = await bundle(extensions, { required, provides: registered })
  assert.deepEqual(app.requirements.features.filter(f => f.required).map(f => f.id), required)
  assert.equal(validateRequirements(app.requirements, { provides: registered }), app.requirements)
  assert.throws(() => validateRequirements(app.requirements), /Missing required contract/)
  for (const change of [{ major: 2 }, { methods: [2] }]) {
    const hosts = structuredClone(registered)
    Object.assign(hosts[1].features[0], change)
    assert.throws(() => validateRequirements(app.requirements, { provides: hosts }), /android/)
  }
  const newer = structuredClone(app.requirements)
  newer.features.find(f => f.required).minMinor += 1
  assert.throws(() => validateRequirements(newer, { provides: registered }), /Missing required contract/)
  const iosOnly = catalog.contracts.find(c => c.id === 'domport.ios.probe')
  const snapshot = provides(catalog, 'ios', [iosOnly.methods[0].slot], { allowTestProbes: true })
  const options = { required: [iosOnly.id], provides: [snapshot, registered[1]] }
  await assert.rejects(bundle(extensions, options), /android/)
  await bundle(extensions, { ...options, targets: ['ios'] })
  await assert.rejects(bundle(standard, { classic: true, required, provides: registered }), /absent from output/)
})

test('tree shaking eliminates unused imports and the plugin rejects unknown grants', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domport-tree-shaking-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'test.js')
  await writeFile(path, `
    import { probe } from '@domport/ios/probe'
    import { haptics } from '@domport/haptics'
    globalThis.click = haptics.selectionChanged
    globalThis.label = '__dp_unused'
  `)
  const result = await bundle(path)
  assert.deepEqual(result.requirements.features.map(f => f.id), [haptic.id])
  assert(!result.inputs.includes('packages/ios/probe.js'))
  await assert.rejects(bundle(path, { classic: true }), /standalone classic script/)
  await writeFile(path, 'globalThis.click = __dp_arbitrary_grant')
  await assert.rejects(bundle(path), /Unexpected grant/)
  await writeFile(path, "import { probe } from '@domport/ios/missing'; globalThis.probe=probe")
  await assert.rejects(bundle(path), /Could not resolve/)
})

test('explicit manifests reject malformed and mismatched contracts', async () => {
  const app = await bundle(extensions)
  for (const change of [{ id: 'x.invalid' }, { major: 0 }, { minMinor: -1 }, { methods: [] },
    { methods: [1, 1] }, { methods: [99] }, { required: 'yes' }]) {
    const manifest = structuredClone(app.requirements)
    Object.assign(manifest.features[0], change)
    assert.throws(() => validateRequirements(manifest))
  }
  assert.throws(() => validateRequirements(app.requirements, { targets: [] }))
  assert.throws(() => validateRequirements(app.requirements, { targets: ['ios', 'ios'] }))
  assert.throws(() => validateRequirements(app.requirements, { provides: [registered[0], registered[0]] }))
})

test('classic validation sees the exact deployed bytes even when bundling removes a global function', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domport-classic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'classic.js')
  const source = 'function later() { return __dp_arbitrary_grant() }'
  await writeFile(path, source)
  const shaken = await bundle(path)
  assert.deepEqual(shaken.requirements.features, [])
  assert(!Buffer.from(shaken.code).toString().includes('__dp_arbitrary_grant'))
  await assert.rejects(bundle(path, { classic: true }), /Unexpected grant in output __dp_arbitrary_grant/)
  await writeFile(path, 'if (false) { __dp_unreachable() }')
  await assert.rejects(bundle(path, { classic: true }), /Unexpected grant in output __dp_unreachable/)
  await writeFile(path, 'function dormant() { return \\u005f_dp_escaped() }')
  await assert.rejects(bundle(path, { classic: true }), /Unexpected grant in output __dp_escaped/)
  await writeFile(path, 'function dormant() { return ' + slot + '() }')
  await assert.rejects(bundle(path, { classic: true }), /Unexpected grant/)
  const harmless = '// __dp_comment\r\nfunction later() { return "__dp_string" }\r\n'
  await writeFile(path, harmless)
  const classic = await bundle(path, { classic: true })
  assert.deepEqual(classic.code, Buffer.from(harmless))
  assert.deepEqual(classic.requirements.features, [])
})
