import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyze, analyzeAll } from '../../../packages/codegen/src/native/analyze.mjs'
import { checkLedger, compile, discover, generate, ledgerEntries } from '../../../packages/codegen/src/native/index.mjs'
import { provides, writeProvides } from '../../../packages/codegen/src/native/registration.mjs'
import { contents, fixture, root } from './helpers.mjs'

const pin = JSON.parse(contents('contracts/fixtures/extensions.json'))
const known = JSON.parse(contents('generated/extensions/capability.json'))
const grants = JSON.parse(contents('generated/extensions/grants.json')).bindings
const source = fixture()
const change = (a, b) => {
  assert(source.source.includes(a))
  return { ...source, source: source.source.replace(a, b) }
}

test('the shared entry emits deterministically, checks every byte and reports stale output without rewriting', t => {
  const first = generate({ root, check: true })
  const second = compile(discover(root).reverse())
  assert.deepEqual(first, second)
  const temp = mkdtempSync(join(tmpdir(), 'domport-contract-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  for (const spec of discover(root)) cpSync(join(root, spec.path), join(temp, spec.path))
  generate({ root: temp })
  generate({ root: temp })
  for (const [file, data] of first.outputs) assert.equal(readFileSync(join(temp, file), 'utf8'), data, file)
  const stale = join(temp, 'packages/ios/probe.js')
  writeFileSync(stale, 'stale')
  assert.throws(() => generate({ root: temp, check: true }), { code: 'DP112' })
  assert.equal(readFileSync(stale, 'utf8'), 'stale')
  writeFileSync(join(temp, 'generated/extensions/old.rs'), 'obsolete')
  assert.throws(() => generate({ root: temp, check: true }), /Stale generated/)
})

test('generated metadata matches the frozen ABI, slots and platform-specific outputs', () => {
  const subset = known.contracts.map(({ id, major, minor, targets, methods, testOnly }) => ({
    id, major, minor, targets, ...(testOnly ? { testOnly } : {}),
    methods: methods.map(({ id, name, scope, thread }) => ({ id, name, scope, thread })),
  }))
  assert.deepEqual(subset, pin.contracts.toSorted((a, b) => a.id.localeCompare(b.id)))
  assert.deepEqual(grants.map(g => g.slot), [
    '__dp_domport_android_probe_v1_m1', '__dp_domport_haptics_v1_m1', '__dp_domport_ios_probe_v1_m1',
  ])
  assert.doesNotMatch(contents('generated/extensions/ios/DomportExtensions.swift'), /AndroidProbe/)
  assert.doesNotMatch(contents('generated/extensions/android/DomportExtensions.kt'), /IosProbe/)
  const { outputs } = compile([fixture('live-activities')])
  assert(![...outputs.keys()].some(k => k.startsWith('generated/extensions/android/')))
  assert.match(outputs.get('generated/extensions/ios/DomportExtensions.swift'), /func start\(input: IosLiveActivitiesStartRequest\)/)
})

test('type analysis preserves nested data and distinguishes omission from nullable values', () => {
  const c = analyze(source)
  const echo = c.methods[0]
  assert.deepEqual(echo.args[0].type, echo.returns.value.value)
  const fields = Object.fromEntries(echo.args[0].type.fields.map(f => [f.name, f]))
  assert.equal(fields.note.optional, true)
  assert.equal(fields.note.type.kind, 'nullable')
  assert.equal(fields.special.type.kind, 'null')
  assert.equal(fields.scores.type.value.value.kind, 'number')
  assert.equal(fields.phase.type.values[2], '승인')
  assert.equal(fields.records.type.value.name, 'Detail')
  assert.equal(c.methods[1].slot, '__dp_domport_round_trip_v2_m9')
})

test('reject unsupported and executable syntax before generation, with source locations', () => {
  const cases = [
    change('count: number', 'count: any'),
    change('count: number', 'count: unknown'),
    change('count: number', 'count: () => number'),
    change('count: number', 'count: { f(): string }'),
    change('count: number', 'count: number | string'),
    change('count: number', 'count: bigint'),
    change('count: number', 'count: typeof globalThis'),
    change('count: number', 'count: [number, string]'),
    change('count: number', 'count: Array<Detail>'),
    change('count: number', 'count: Envelope'),
    change('count: number', 'count: number\n  count: string'),
    change('count: number', '[Date.now()]: number'),
    change('count: number', 'count: undefined'),
    change('measure(input: string', 'echo(input: string'),
    change('input: Envelope', '...input: Envelope[]'),
    change('input: Envelope', 'input?: Envelope'),
    change('input: Envelope', 'input: Envelope = null'),
    change('input: Envelope', 'input: Missing'),
    change('input: Envelope', 'input: Promise<Envelope>'),
    change('Promise<NativeResult<Envelope>>', 'Promise<Envelope>'),
    change('Promise<NativeResult<Envelope>>', 'NativeResult<Envelope>'),
    change('@targets ios android', '@targets windows'),
    change('@targets ios android', '@targets ios ios'),
    change('@major 2', '@major 0'),
    change('@methodId 7', '@methodId 0'),
    change('@methodId 7', '@methodId 4294967296'),
    change('@methodId 9', '@methodId 7'),
    change('@scope test.echo', '@scope invalid scope'),
    change('@thread ui', '@thread script'),
    change('type { NativeResult }', '{ NativeResult }'),
    change("from '@domport/client'", "from 'outside'"),
    change('export type Phase', 'export type Phase<T>'),
    change("'paid'", "'draft'"),
    { ...source, source: '// @ts-nocheck\n' + source.source },
    { ...source, source: source.source + '\nglobalThis.domportAuthorExecuted = true\n' },
  ]
  for (const c of cases) assert.throws(() => analyze(c), e =>
    /^DP10\d$/.test(e.code) && e.file === c.path && e.line > 0 && e.column > 0, c.source)
  assert.equal(globalThis.domportAuthorExecuted, undefined)
  assert.throws(() => analyzeAll([source, source]), { code: 'DP101' })
  assert.throws(() => analyzeAll([source, { ...change('domport.round-trip', 'domport.round.trip'), entry: './other' }]),
    { code: 'DP101' })
})

test('permanent IDs cannot silently change, be reused after retirement or downgrade', () => {
  const c = analyze(source)
  const current = ledgerEntries([c])
  checkLedger([c], current)
  for (const replacement of [
    change('count: number', 'count: string'),
    change('echo(input', 'read(input'),
    change('@minor 1', '@minor 0'),
    change('@scope test.echo', '@scope test.modify'),
    change('@targets ios android', '@targets ios'),
    change('@methodId 7', '@methodId 2'),
  ]) assert.throws(() => checkLedger([analyze(replacement)], current), { code: 'DP111' })
  current['domport.round-trip@2'].retired.push(7)
  assert.throws(() => checkLedger([c], current), { code: 'DP111' })
})

test('host manifests include only linked registrations and reject foreign, unknown, duplicate or disallowed slots', t => {
  const [android, haptics, ios] = grants.map(g => g.slot)
  const allow = { allowTestProbes: true }
  assert.deepEqual(provides(known, 'ios', []).features, [])
  for (const [os, local, other] of [['ios', ios, android], ['android', android, ios]]) {
    assert.deepEqual(provides(known, os, [haptics]).features, [{ id: 'domport.haptics', major: 1, minor: 0, methods: [1] }])
    assert.equal(provides(known, os, [haptics, local], allow).features.length, 2)
    assert.throws(() => provides(known, os, [local]), { code: 'DP113' })
    for (const invalid of [[other], [haptics, haptics], ['not-a-slot']]) {
      assert.throws(() => provides(known, os, invalid, allow), { code: 'DP113' })
    }
  }
  const temp = mkdtempSync(join(tmpdir(), 'domport-host-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const path = join(temp, 'domport.provides.json')
  writeProvides(path, known, 'ios', [haptics, ios], allow)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), provides(known, 'ios', [haptics, ios], allow))
})
