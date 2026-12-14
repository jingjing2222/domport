import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectDevice } from '../../../e2e/full/devices/index.mjs'
import { Unavailable } from '../../../e2e/full/devices/identity.mjs'
import { git } from '../../../harness/log.mjs'
import { digest } from '../../../harness/evidence.mjs'
import { build, stageInputs } from '../../../bench-startup/ios/build.mjs'
import { launched, phone, simulation } from '../../../bench-startup/ios/index.mjs'
import { readFootprints } from '../instruments.mjs'
import { save, verifyIOS, viewportOf } from './verify.mjs'

export { verifyIOS }
const swift = (...files) => files.map(file => readFileSync(new URL(file+'.swift',import.meta.url),'utf8')).join('\n')
const identifier = () => 'dev.domport.scenes.r' + randomBytes(16).toString('hex')

// The app gets a fresh, explicitly enumerated sandbox. Never copy the
// source tree, signatures, project keys or other run directories into it.
export function calibrationInput(schedule) {
  if (schedule.calibration == null || schedule.calibration === false) return []
  assert.equal(schedule.calibration,true)
  const {trials}=schedule
  assert(trials.length > 0 && trials.every(trial =>
    trial.host === 'webview' && trial.source === 'web' && trial.cache === 'cold-reset' &&
    trial.warmup === false && typeof trial.key === 'string'))
  assert.equal(new Set(trials.map(trial=>trial.key)).size,trials.length)
  return ['calibration.json']
}

function inputs(source, assets, schedule) {
  const files = ['plan.json']
  save(assets, 'plan.json', schedule)
  const calibration = calibrationInput(schedule)
  if (!schedule.trials.length) return files
  const views = JSON.parse(readFileSync(join(source,'views.json')))
  const selected = new Set(['views.json', ...calibration])
  let web = false
  for (const trial of schedule.trials) {
    const { view, payloadSHA256 } = views[trial.key]
    assert.equal(trial.payloadSHA256, payloadSHA256)
    assert.deepEqual(view.viewport, schedule.viewport)
    if (trial.source === 'local') {
      assert.match(trial.scene, /^[a-z0-9-]+$/)
      const entry = 'local/' + trial.scene + '.html'
      assert.equal(digest(readFileSync(join(source,entry))),payloadSHA256)
      selected.add(entry)
    } else {
      assert.equal(trial.source,'web')
      web = true
    }
  }
  if (web) {
    selected.add('web.json')
    selected.add('ca.pem')
  }
  if (existsSync(join(source,'blobs'))) {
    for (const file of readdirSync(join(source,'blobs'))) {
      assert.match(file, /^[0-9a-f]{64}$/)
      selected.add('blobs/' + file)
    }
  }
  stageInputs(source, assets, [...selected])
  return [...files, ...selected]
}

// Only the disposable SDK can request a revision-bound scene observation.
// The shipping target has neither this diagnostic API nor benchmark clocks.
export function instrument(ios) {
  const file = join(ios,'Runtime/DocumentThread.swift')
  const before = readFileSync(file,'utf8')
  const call = 'let status = dp_pointer(handle, sample)'
  assert.equal(before.split(call).length,2)
  const runtime = join(ios,'Runtime/DomportDocumentRuntime.swift')
  const source = readFileSync(runtime,'utf8')
  const command = 'enum DocumentCommand: Sendable {'
  const dispatch = 'switch command {'
  for (const tag of [command, dispatch]) assert.equal(before.split(tag).length,2)
  assert(!source.includes('SceneReading'))
  const observed = before
    .replace(command, command+'\n    case scene(SceneReading)')
    .replace(dispatch, dispatch+'\n        case .scene(let observation):\n            observation.read(handle)\n            return')
  writeFileSync(runtime,source+'\n'+swift('Observer'))
  writeFileSync(file,observed.replace(call,[
    'let pointerStart = DispatchTime.now().uptimeNanoseconds',call,
    'let elapsed = DispatchTime.now().uptimeNanoseconds - pointerStart',
    'if status == DP_OK && pointer.phase == DP_POINTER_DOWN {',
    '    deliver(.processed(generation: generation, ScrollObservation(phase: "pointerDown",',
    '        viewId: pointer.hit.viewId, sequence: UInt64(pointer.pointer), monotonicNs: pointerStart,',
    '        durationNs: elapsed, x: pointer.hit.x, y: pointer.hit.y)))',
    '}'
  ].join('\n            ')))
}

export function prepareBuild({ work, assets: source, schedule, unsigned = false, appId = identifier() }) {
  const assets = join(work, 'private')
  mkdirSync(assets, { mode: 0o700 })
  const files = inputs(source, assets, schedule)
  const probe = !schedule.trials.length
  const scenes = { files, instrument, app: probe ? swift('Geometry','Viewport') :
    swift('Geometry','Fonts','Peer','Native','Scope','Host','Controller'),
    ui: probe ? swift('ViewportTest') : swift('Pixels','UITests') }
  const built = build({ work, assets, schedule, appId, physical: schedule.physical, sha: schedule.sha, unsigned, scenes })
  return { ...built, appId, sha:schedule.sha }
}

async function launch(opts, schedule, collect) {
  const { out, sha, physical, stage } = opts
  assert(isAbsolute(out))
  assert.equal(schedule.platform,'ios')
  assert.equal(schedule.sha,sha)
  assert.equal(schedule.physical,physical)
  assert.equal(schedule.stage,stage)
  assert(physical || stage === 'integration')
  assert.equal(git('rev-parse','HEAD'),sha)
  if (physical) {
    const device = inspectDevice('ios')
    if (!device.available) throw new Unavailable(device.reason)
  }
  mkdirSync(out,{recursive:true,mode:0o700})
  const work = mkdtempSync(join(tmpdir(),'domport-scenes-'))
  try {
    const built = prepareBuild({ ...opts, work, schedule })
    const { binary, archive, appId } = built
    assert.equal(git('rev-parse','HEAD'),sha)
    const session = physical ? phone : simulation
    const metadata = { sha, physical, stage, appId, binary, archive }
    const outcome = await session(built, async (destination, read) => {
      const state = launched(work,built.xctestrun,destination,180000 + schedule.trials.length*80000)
      const receive = async (name, marker, initialDelay) => {
        let next = performance.now()+initialDelay
        for (;;) {
          if (state.exit !== undefined || state.available.has(marker) || performance.now() >= next) {
            const raw = await read(name)
            if (raw?.length) return raw
            assert.equal(state.exit,undefined,'Native capture missing ' + name)
            next = performance.now()+1200
          }
          await Promise.race([state.finished,delay(250)])
        }
      }
      try {
        const result = await collect({ metadata, receive })
        await state.finished
        assert.equal(state.exit,0,'iOS scene test did not finish cleanly')
        return result
      } finally {
        if (state.exit === undefined) {
          state.task.kill('SIGTERM')
          await state.finished
        }
      }
    })
    assert.equal(git('rev-parse','HEAD'),sha)
    return outcome
  } finally { rmSync(work,{force:true,recursive:true}) }
}

export async function viewportIOS(opts) {
  const { out, platform='ios', sha, stage, physical } = opts
  return launch(opts, { protocol:1,sha,stage,platform,physical,trials:[] }, async ({metadata,receive}) => {
    const observed = JSON.parse(await receive('viewport.json',0,5000))
    const viewport = viewportOf(observed)
    save(out,'ios-viewport.json',{...metadata,observed,viewport})
    return viewport
  })
}

export async function runIOS(opts) {
  const { out, assets, viewport, schedule, onTrial } = opts
  assert(isAbsolute(assets) && typeof onTrial === 'function')
  assert.deepEqual(schedule.viewport,viewport)
  assert(schedule.trials.length > 0)
  const directory = schedule.physical && !schedule.calibration && process.env.DOMPORT_IOS_INSTRUMENTS_DIR
  if (directory) assert(isAbsolute(directory))
  const rows = []
  const original = []
  const metadata = await launch(opts, schedule, async ({metadata,receive}) => {
    mkdirSync(join(out,'ios'),{mode:0o700})
    if (directory) {
      const target = JSON.parse(await receive('capture.json',-1,2000))
      assert(target.sha === metadata.sha && Number.isSafeInteger(target.pid) && target.pid>0)
      save(out,'ios/capture.json',{...target,appId:metadata.appId})
    }
    for (const trial of schedule.trials) {
      const name = 'row-' + trial.index + '.json'
      const bytes = await receive(name,trial.index,4900)
      const path = 'ios/'+name
      writeFileSync(join(out,path),bytes,{flag:'wx',mode:0o600})
      const row = JSON.parse(bytes)
      assert.deepEqual(row.trial,trial)
      assert.equal(row.sha,metadata.sha)
      rows.push(row)
      original.push({path,sha256:digest(bytes)})
      await onTrial(structuredClone(row))
    }
    return metadata
  })
  let instruments = null
  if (directory) {
    const cell = schedule.trials[0].cell
    const until = performance.now()+180000
    while (performance.now() < until && !existsSync(join(directory,String(cell)))) await delay(1000)
    const data = readFootprints({ directory, cell, rows, metadata })
    if (data) instruments = save(out,'ios/instruments.json',data)
  }
  const sources = save(out,'ios/sources.json',{protocol:1,metadata,viewport,cell:schedule.cell,original,instruments})
  return {binary:metadata.binary,archive:metadata.archive,count:rows.length,sources}
}
