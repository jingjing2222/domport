import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { runners } from '../../../harness/evidence.mjs'

const run = promisify(execFile)
async function xc(...args) {
  const {stdout} = await run('xcrun',['simctl',...args],{timeout:60000,maxBuffer:24<<20})
  return stdout.trim()
}

export async function withSimulator(use,existing = process.env.DOMPORT_SIMULATOR) {
  const pin = runners.ios.simulator
  const type = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro'
  const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-'+pin.os.replaceAll('.','-')
  const runtimes = JSON.parse(await xc('list','runtimes','-j')).runtimes
  assert(runtimes.some(row => row.identifier === runtime && row.buildversion === pin.build && row.isAvailable))
  const id = existing ?? await xc('create','Domport-S08-'+process.pid,type,runtime)
  assert.match(id,/^[A-Fa-f0-9-]{36}$/)
  const sim = (op,...args) => xc(op,id,...args)
  if (!existing) await sim('boot')
  try {
    await sim('bootstatus','-b')
    const list = JSON.parse(await xc('list','devices','booted','-j')).devices
    assert(list[runtime]?.some(row => row.udid === id && row.deviceTypeIdentifier === type))
    async function withInstall(app,use,{pkg='dev.domport.sitechecks',kind='native'}={}) {
      const installed = await sim('listapps')
      assert(!installed.includes('"'+pkg+'"'),'Private test package already installed on this simulator')
      await sim('install',app)
      let counter = 0
      try {
        const dir = join(await sim('get_app_container',pkg,'data'),'Documents')
        mkdirSync(dir,{recursive:true})
        const file = name => join(dir,name)
        function send(name,value) {
          writeFileSync(file(name+'.tmp'),JSON.stringify(value),{mode:0o600})
          renameSync(file(name+'.tmp'),file(name))
        }
        async function command(op,request={}) {
          const id = ++counter
          send('command',{...request,op,id})
          const deadline = performance.now()+25000
          do {
            if (existsSync(file('response'))) {
              const reply = JSON.parse(readFileSync(file('response')))
              if (reply.id === id) {
                if (reply.error) throw new Error('iOS '+op+' failed '+reply.error)
                assert.equal(reply.kind,kind)
                assert.match(reply.nativeClass,/\.DomportView$/)
                return reply
              }
            }
            await delay(20)
          } while (performance.now() < deadline)
          throw new Error('Timed out on iOS '+op)
        }
        async function start(options={}) {
          if (counter) await sim('terminate',pkg)
          for (const key of ['start','command','response']) rmSync(file(key),{force:true})
          if (kind === 'rn') send('start',options)
          const launch = await sim('launch',pkg)
          assert.match(launch,/:\s*\d+$/)
          return command('hello')
        }
        const screenshot = async () => {
          const file = join(dir, 'presented.png')
          try {
            await sim('io','screenshot','--type=png',file)
            const png = readFileSync(file)
            assert.equal(png.subarray(1,4).toString(),'PNG')
            return png
          } finally { rmSync(file,{force:true}) }
        }
        return await use({command,start,screenshot,reverse:(_ports,action) => action(),
          kind,platform:'ios',smoke:false,device:pin.model,osBuild:pin.build})
      } finally { await sim('uninstall',pkg) }
    }
    return await use({withInstall,device:pin.model,osBuild:pin.build,id})
  } finally {
    if (!existing) {
      try { await sim('shutdown') } finally { await sim('delete') }
    }
  }
}
