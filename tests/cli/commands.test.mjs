import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { command, dispatch } from '../../packages/cli/index.js'
import { commands, encodeSource } from '../../packages/react-native/request.js'
import { root } from '../../examples/rn/native.mjs'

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
