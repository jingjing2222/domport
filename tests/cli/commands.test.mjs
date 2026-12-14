import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { command, dispatch } from '../../packages/cli/index.js'
import { commands, encodeSource } from '../../packages/react-native/request.js'
import { root } from '../../examples/rn/native.mjs'
import { prepareSimulator } from '../../examples/rn/ios/run.mjs'

test('RN uses a logged cold boot before app inspection and leaves borrowed simulators running', () => {
  const events = []
  const base = {
    device: 'dedicated', app: 'dev.domport.example', out: '/results',
    sim(op) { events.push(op); return '' },
    run(...args) { events.push(args) }
  }
  prepareSimulator(base)
  assert.deepEqual(events.splice(0), [
    ['/results/rn-boot.log', 'xcrun', ['simctl', 'bootstatus', 'dedicated', '-b']], 'listapps'
  ])
  prepareSimulator({ ...base, existing: 'dedicated' })
  assert.deepEqual(events.splice(0), ['listapps'])
  assert.throws(() => prepareSimulator({ ...base, run() { throw Error('setup failed') } }), /setup failed/)
  assert.deepEqual(events, [])
  for (const existing of [undefined, 'dedicated']) {
    assert.throws(() => prepareSimulator({ ...base, existing, sim: () => base.app }), /namespace occupied/)
  }
})

test('URL, channel and local document inputs stay identical across platforms', () => {
  for (const target of ['ios','android']) {
    const run = (...args) => command(['run','--target',target,'--output','run',...args])
    const url = 'https://wp.test:8443/blog/?s=%E6%B5%8B%E8%AF%95#results'
    assert.deepEqual(run('--url',url).source, { kind:'url', url })
    assert.deepEqual(run('--app','catalog','--channel','preview').source,
      { kind:'app', appId:'catalog', channel:'preview' })
    const path = join(root, 'contracts/fixtures/render.js')
    assert.ok(run('--document',path,'--base-url',url).source.content.equals(readFileSync(path)))
    for (const args of [['--url',url,'--app','x'], ['--url',url,'--channel','x'],
      ['--example','extensions'], ['--url','javascript:alert(1)'], ['--url','https://a:b@wp.test/'],
      ['--url',url,'--url',url], ['--document',path], ['--url',url,'--inject','script']]) {
      assert.throws(() => run(...args))
    }
  }
})

test('a request cannot transfer host grants, extra private fields or node operations', () => {
  const source = { kind:'url', url:'https://example.test/', grants:['haptics'], ca:'fake', profile:'admin' }
  assert.deepEqual(encodeSource(source), { kind:source.kind, url:source.url })
  assert.throws(() => encodeSource({ kind:'document', baseURL:source.url, content:'string' }))
  assert.throws(() => encodeSource({ kind:'app', appId:'../app' }))
  assert.throws(() => encodeSource({ kind:'app', appId:'a', channel:'a/b' }))
  assert.throws(() => encodeSource({ kind:'appendChild' }))
  const events = []
  const control = commands(e => events.push(e))
  control.open('catalog')
  control.loadURL(source.url)
  control.load({ baseURL:source.url, content:Uint8Array.of(0, 255), grants:['haptics'] })
  control.back(); control.forward(); control.retry(); control.cancel(); control.dispose()
  assert.deepEqual(events.map(e => e.kind), ['app','url','document','back','forward','retry','cancel','dispose'])
  assert.deepEqual(events[2], { kind:'document', baseURL:source.url, content:[0,255] })
  assert.equal(control.evaluate, undefined)
})

test('a required registration is checked against each selected target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'domport-requires-'))
  try {
    const manifest = join(dir,'requires.json')
    const provides = join(dir,'ios.json')
    const method = { id:'domport.haptics', major:1, methods:[1] }
    writeFileSync(manifest,JSON.stringify({ format:1, features:[{ ...method, minMinor:0, required:true }] }))
    writeFileSync(provides,JSON.stringify({ format:1, target:'ios', features:[{ ...method, minor:0 }] }))
    const request = command(['compatibility','--manifest',manifest,'--provides',provides])
    await assert.rejects(dispatch(request), /Missing required/)
    assert.deepEqual(await dispatch({ ...request, target:'ios' }), { compatible:true })
    await assert.rejects(dispatch({ ...request, target:'android' }), /Missing required/)
  } finally { rmSync(dir, { recursive:true, force:true }) }
})

test('recovery actions use the native controller selected by the embedder', async () => {
  for (const action of ['status','activate']) {
    const manifest = join(root,'contracts/host.ts')
    const request = command(['ota',action,'--manifest',manifest])
    let observed
    await dispatch(request, { recovery:{ [action](config) { observed = config } } })
    assert.deepEqual(observed, { manifest })
  }
  assert.throws(() => command(['ota','inject','--manifest','arbitrary']))
})

test('sites selects the integrated origin suite without accepting URL, CA or alternate script inputs', async () => {
  const sha = 'a'.repeat(40)
  for (const target of ['ios', 'android']) {
    const parse = (...rest) => command(['sites', '--target', target, '--output', 'sites-run', ...rest])
    assert.deepEqual(parse(), { command: 'sites', target, output: resolve('sites-run'), stage: 'integration',
      sha: undefined, paired: false })
    assert.equal(parse('--paired').paired, true)
    for (const stage of ['w13', 'candidate', 'main']) {
      assert.throws(() => parse('--stage', stage))
      assert.equal(parse('--stage', stage, '--sha', sha).paired, true)
    }
    for (const args of [['--url', 'https://invalid.example'], ['--ca', 'arbitrary.pem'], ['--driver', 'bad'],
      ['--target', target], ['--paired', '--paired'], ['--stage', 'unknown'], ['--sha', 'origin/main']]) {
      assert.throws(() => parse(...args))
    }
  }
  assert.throws(() => command(['sites', '--target', 'other', '--output', 'sites-run']))
  assert.throws(() => command(['sites', '--target', 'ios']))
  const directory = mkdtempSync(join(tmpdir(), 'domport-cli-guard-'))
  try {
    const file = join(directory, 'never-created')
    const run = (...args) => spawnSync(process.execPath, ['packages/cli/bin.mjs', 'sites', '--target', 'ios',
      '--output', file, ...args], { cwd: root, encoding: 'utf8' })
    const stale = run('--sha', '0'.repeat(40))
    assert.equal(stale.status, 1)
    assert.match(stale.stderr, /selected commit/)
    await assert.rejects(dispatch(command(['sites', '--target', 'ios', '--output', directory])), /fresh output/)
    if (!existsSync(join(root, 'tests/e2e/remote/run.mjs'))) {
      const unavailable = run('--paired')
      assert.equal(unavailable.status, 1)
      assert.match(unavailable.stderr, /S08 URL suite is unavailable/)
    }
    assert.ok(!existsSync(file))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
