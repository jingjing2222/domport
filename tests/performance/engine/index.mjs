import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from '../../../examples/frameworks/build.mjs'
import { target } from '../../conformance/target.mjs'
import { inspectDevice } from '../../e2e/full/devices/index.mjs'
import { verifyEngine } from './verify.mjs'
export { verifyEngine }

const root = fileURLToPath(new URL('../../../', import.meta.url))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding:'utf8', timeout:30000 }).trim()
}

function current(sha) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'dirty tracked sources')
}

// Called once by either the CLI runner or the signed iOS app packager.
// The unmodified W06 inputs are bundled as bytes. The probe does not read URLs.
export async function prepareEngine({ out, stage, sha, platform }) {
  current(sha)
  assert(isAbsolute(out))
  assert(['integration','w13','candidate','main'].includes(stage))
  assert(['android','ios'].includes(platform))
  mkdirSync(out, { recursive:true })
  const input = join(out,'engine-input.json'), report = join(out,'engine.json')
  const device = join(out,'engine-device.json')
  for (const name of [input,report,device]) assert(!existsSync(name),'fresh engine output required')
  const fixtures = join(out,'frameworks')
  mkdirSync(fixtures)
  const built = await build(fixtures)
  const bytes = name => {
    const raw = readFileSync(join(fixtures, name+'.json'))
    assert.equal(sha256(raw), built[name].digest)
    return raw.toString('utf8')
  }
  const payload = {sha, stage, platform, reactClient:bytes('react-client'),vueHydrate:bytes('vue-hydrate')}
  writeFileSync(input, JSON.stringify(payload), { flag:'wx' })
  current(sha)
  return {input,report,device}
}

function withLog(log, run) {
  const fd = openSync(log,'wx')
  try { return run(['ignore',fd,fd]) } finally { closeSync(fd) }
}

function mobileBinary(sha, name, out) {
  current(sha)
  const args = ['build','--locked','--release','--target',name,'-p','domport-runtime',
    '--example','engine-probe','--features','engine-probe']
  withLog(join(out,'engine-build.log'), stdio =>
    execFileSync('cargo', args, {cwd:root,stdio,timeout:3600000}))
  current(sha)
  return resolve(root,process.env.CARGO_TARGET_DIR ?? 'target',name,'release','examples','engine-probe')
}

function android(serial, binary, {input,report}, out) {
  const adb = (...args) => execFileSync('adb',['-s',serial,...args],{encoding:'utf8',timeout:90000}).trim()
  const dir = '/data/local/tmp/domport-engine-'+randomBytes(12).toString('hex')
  adb('shell','mkdir','-m','700',dir)
  try {
    adb('push',binary,input,dir+'/')
    adb('shell','chmod','700',dir+'/engine-probe')
    for (const [name,path] of [['engine-probe',binary],['engine-input.json',input]]) {
      assert.equal(adb('shell','sha256sum',dir+'/'+name).split(/\s/)[0],sha256(readFileSync(path)))
    }
    withLog(join(out,'engine-run.log'),stdio =>
      execFileSync('adb',['-s',serial,'shell',dir+'/engine-probe',dir+'/engine-input.json',dir+'/engine.json'],
        {stdio,timeout:600000}))
    adb('pull',dir+'/engine.json',report)
    assert.equal(adb('shell','sha256sum',dir+'/engine.json').split(/\s/)[0],sha256(readFileSync(report)))
  } finally {
    // Only the unique owned scratch directory is removed.
    adb('shell','rm','-rf',dir)
  }
}

export async function runEngine(options) {
  const {out,stage,sha,platform} = options
  const physical = stage !== 'integration'
  if (physical) {
    assert.equal(process.env.DOMPORT_PHYSICAL_RUN,sha,'select the exact physical release')
    assert.equal(platform,'android','use prepareEngine and the signed iOS host for physical iPhone runs')
    const inspection = inspectDevice(platform)
    assert(inspection.available,inspection.reason)
  }
  const files = await prepareEngine(options)
  const serial = physical ? process.env.DOMPORT_ANDROID_DEVICE : process.env.ANDROID_SERIAL
  const sim = process.env.DOMPORT_SIMULATOR
  const identity = target({platform,stage,serial,sim,physical})
  const binary = mobileBinary(sha, identity.target, out)
  const manifest = {...identity, physical, binarySHA256:sha256(readFileSync(binary))}
  if (platform==='android') {
    const wm = cmd => execFileSync('adb',['-s',serial,'shell','wm',cmd], {encoding:'utf8',timeout:15000}).trim()
    Object.assign(manifest,{screen:wm('size'),density:wm('density')})
  }
  writeFileSync(files.device,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'})
  if (platform === 'ios') {
    withLog(join(out,'engine-run.log'),stdio => execFileSync('xcrun',
      ['simctl','spawn',sim,binary,files.input,files.report],{stdio,timeout:600000}))
  } else {
    android(serial,binary,files,out)
  }
  current(sha)
  const summary = verifyEngine(options)
  writeFileSync(join(out,'result.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'})
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { parseArgs } = await import('node:util')
  const { values } = parseArgs({options:Object.fromEntries(
    ['sha','out','stage','platform'].map(key=>[key,{type:'string'}]))})
  console.log(JSON.stringify(await runEngine(values)))
}
