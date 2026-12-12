import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { target } from '../target.mjs'
import { runners } from '../../harness/evidence.mjs'
import { digest } from './server.mjs'

export function build(summary, log) {
  const {platform, stage, physical, sha} = summary
  if (physical) {
    assert.equal(process.env.DOMPORT_PHYSICAL_RUN, sha, 'Select the exact release SHA for a physical run')
    assert(platform !== 'ios', 'A physical run requires the signed iPhone runner')
  }
  const serial = physical ? process.env.DOMPORT_ANDROID_DEVICE : process.env.ANDROID_SERIAL
  const sim = process.env.DOMPORT_SIMULATOR
  Object.assign(summary, target({platform, stage, physical, serial, sim}))
  summary.os = platform === 'ios' ? runners.ios.simulator.os
    : execFileSync('adb',['-s',serial,'shell','getprop','ro.build.version.release'],{encoding:'utf8',timeout:30000}).trim()
  const args = ['build','--locked','-p','domport-runtime','--features','conformance','--example','wpt-probe',
    '--target',summary.target,...(summary.profile === 'release' ? ['--release'] : [])]
  writeFileSync(log,JSON.stringify(['cargo', ...args])+'\n')
  execFileSync('cargo', args, {env:{...process.env,DOMPORT_WPT_SHA:sha},stdio:['ignore',log,log], timeout:1800000})
  const binary = resolve(process.env.CARGO_TARGET_DIR ?? 'target',summary.target,summary.profile,'examples','wpt-probe')
  summary.binarySHA256 = digest(readFileSync(binary))
  return {binary,serial,sim}
}

export function execute(summary, app, config, out, log) {
  const {platform, sha} = summary
  const {binary,serial,sim} = app
  const adb = (...args) => execFileSync('adb',['-s',serial,...args],{encoding:'utf8',timeout:90000}).trim()
  const file = join(out,'manifest.json')
  const run = (exe,args) => {
    const result = spawnSync(exe,args,{timeout:1260000,maxBuffer:128<<20})
    writeFileSync(join(out,'results.jsonl'),result.stdout ?? Buffer.alloc(0),{flag:'wx'})
    writeFileSync(log,result.stderr ?? Buffer.alloc(0))
    if (result.error) throw result.error
    return result.status
  }
  const create = port => {
    const cases = config.cases.map(test => {
      const url = new URL(test.url)
      url.port = port
      return {...test,url:String(url)}
    })
    const manifest = {sha,platform,commit:config.commit,tree:config.tree,ca:config.ca,cases}
    const archive = JSON.stringify(manifest)
    writeFileSync(file, archive, {flag:'wx'})
    summary.manifestSHA256 = digest(archive)
    return manifest
  }
  if (platform === 'ios') {
    const manifest = create(config.port)
    return {manifest, exit:run('xcrun',['simctl','spawn',sim,binary,file])}
  }
  const dir = '/data/local/tmp/domport-wpt-'+randomBytes(12).toString('hex')
  adb('shell','mkdir','-m','700',dir)
  try {
    const port = adb('reverse','tcp:0','tcp:'+config.port)
    assert.match(port,/^[1-9]\d{1,4}$/)
    try {
      const manifest = create(port)
      adb('push',binary,file,dir+'/')
      adb('shell','chmod','700',dir+'/wpt-probe')
      for (const [name,hash] of [['wpt-probe',summary.binarySHA256],['manifest.json',summary.manifestSHA256]]) {
        assert.equal(adb('shell','sha256sum',dir+'/'+name).split(/\s/)[0],hash)
      }
      return {manifest,exit:run('adb',['-s',serial,'shell',dir+'/wpt-probe',dir+'/manifest.json'])}
    } finally { adb('reverse','--remove','tcp:'+port) }
  } finally { adb('shell','rm','-rf',dir) }
}
