import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { encodeSource } from '../react-native/request.js'
import { digest, json, logged, root, text } from '../../examples/rn/native.mjs'
import { android } from '../../examples/rn/android/run.mjs'
import { ios } from '../../examples/rn/ios/run.mjs'
import { validate } from './results.js'

export function standardDocument(target, work) {
  const directory = join(work, 'web')
  logged(join(work, 'web.log'), process.execPath,
    ['examples/web/build.mjs', '--check', '--deploy', directory])
  const bytes = readFileSync(join(directory, target, 'standard/app.js'))
  assert.ok(bytes.equals(readFileSync(join(root, 'contracts/fixtures/render.js'))))
  const content = Buffer.concat([Buffer.from('<!doctype html><html><body style="margin:0"><script>'),
    bytes, Buffer.from('</script></body></html>')])
  return { source:{ kind:'document', baseURL:'https://fixture.test/app/', content }, bytes }
}

export async function execute({ target, output, source, example, stage = process.env.DOMPORT_TEST_STAGE ?? 'local', sha }) {
  const driver = { ios, android }[target]
  assert.ok(['ios','android'].includes(target), 'Use --target ios or --target android')
  assert.ok(output, 'Missing --output')
  const head = text('git', 'rev-parse', 'HEAD')
  if (sha !== undefined) assert.equal(head, sha)
  const out = resolve(output)
  mkdirSync(dirname(out), { recursive:true })
  mkdirSync(out)
  const work = mkdtempSync(join(tmpdir(), 'domport-rn-'))
  try {
    const standard = example === 'standard'
    if (example !== undefined) assert.ok(standard, 'Unknown example')
    const fixture = standard ? standardDocument(target, work) : null
    const request = encodeSource(fixture?.source ?? source)
    const sourceBytes = Buffer.from(JSON.stringify(request))
    const input = request.kind === 'url' ? request.url : request.baseURL
    const origin = request.kind === 'app' ? 'app:' + request.appId : new URL(input).origin
    const assets = join(work, 'assets')
    mkdirSync(assets)
    writeFileSync(join(assets, 'input.json'), sourceBytes)
    const entry = join(assets, target === 'ios' ? 'main.jsbundle' : 'index.android.bundle')
    logged(join(out, 'metro.log'), process.execPath, ['examples/rn/bundle.mjs', target, entry])
    const bundle = readFileSync(entry)
    const app = 'dev.domport.rnexample.r' + randomUUID().replaceAll('-', '')
    const native = await driver({ sha:head, stage, standard, work, out, app, sourceBytes, bundle })
    const metadata = { ...native, sha:head, runner:process.env.RUNNER ?? 'local-arm64', stage, standard,
      platform:target, source:request.kind, origin, sourceSha256:digest(sourceBytes),
      bundleSha256:digest(fixture?.bytes ?? (request.kind === 'document' ? Buffer.from(request.content) : sourceBytes)),
      bundleKind:standard ? 'standard-web-script' : request.kind === 'document' ? 'html' : 'source-request',
      metroSha256:digest(bundle), reactNative:'0.89.0', hermes:'260318099.0.9' }
    const verified = validate(out, metadata)
    json(join(out, 'observations.json'), { metadata, verified })
    json(join(out, 'result.json'), { status:'PASS', sha:head, evidence:'observations.json' })
    return metadata
  } catch (error) {
    writeFileSync(join(out, 'failure.log'), String(error.message))
    json(join(out, 'result.json'), { status:'FAIL', sha:head, evidence:'failure.log' })
    throw error
  } finally {
    rmSync(work, { recursive:true, force:true })
  }
}
