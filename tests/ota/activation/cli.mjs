import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { withServer } from '../update/server.mjs'

const execute=promisify(execFile)
const cwd=fileURLToPath(new URL('../../../',import.meta.url))
export async function cli() {
  await execute('cargo',['build','--locked','-p','domport-runtime','--example','recovery-controller'],{cwd,timeout:1800000})
  const binary=resolve(cwd,process.env.CARGO_TARGET_DIR??'target','debug/examples/recovery-controller')
  const root=await mkdtemp('/tmp/domport-ctl-')
  try {
    await withServer(root,async ({control})=>{
      const endpoint=join(root,'controller')
      const proc=spawn(binary,[root],{cwd,stdio:['ignore','pipe','inherit']})
      const done=once(proc,'exit')
      const manifest=join(root,'request.json')
      const config={format:1,app:'catalog',channel:'stable',account:'test-profile'}
      const send=async (command,request=config)=>{
        await writeFile(manifest,JSON.stringify(request))
        const {stdout}=await execute(process.execPath,['packages/cli/bin.mjs','ota',command,'--manifest',manifest],
          {cwd,timeout:15000,env:{...process.env,DOMPORT_RECOVERY_SOCKET:endpoint}})
        return JSON.parse(stdout)
      }
      try {
        const [line]=await Promise.race([once(proc.stdout,'data'),done])
        assert.equal(String(line).trim(),'ready')
        await assert.rejects(send('activate',{...config,account:'other'}),/denied/)
        await assert.rejects(send('activate',{...config,path:'/tmp'}))
        assert.equal(control('stats').length,0)
        const before=await send('status')
        assert.equal(before.stable,1)
        assert.equal(before.staged,null)
        assert.equal(before.transfer,'idle')
        control('delay')
        const acquired=await send('activate')
        assert.equal(acquired.transfer,'pending')
        const deadline=Date.now()+15000
        while(!control('stats').length && Date.now()<deadline) await delay(10)
        assert.equal(control('stats').length,1)
        assert.equal((await send('status')).staged,null)
        control('release')
        let after
        do {
          after=await send('status')
          assert.notEqual(after.transfer,'failed')
        } while(after.transfer==='pending' && Date.now()<deadline)
        assert.equal(after.transfer,'staged')
        assert.equal(after.staged,2)
        assert.equal(after.stable,1)
        assert.deepEqual(after.launches.map(e=>e.action),['stable'])
        assert.ok(!JSON.stringify(after).match(/localKey|signingKey|test-profile|ticket/))
        const socket=createConnection(endpoint)
        socket.write('verify-and-end\n')
        socket.resume()
        assert.deepEqual(await done,[0,null])
        console.log('controller',JSON.stringify({before,after}))
      } finally {
        if(proc.exitCode===null && proc.signalCode===null) proc.kill()
        await done
      }
    })
  } finally {await rm(root,{recursive:true,force:true})}
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await cli()
