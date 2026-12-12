import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../../harness/evidence.mjs'
import { withSimulator, xc } from '../../../platforms/ios/RuntimeTests/simulator.mjs'
import { inputs, verifyCase } from '../../../platforms/ios/RuntimeTests/verify.mjs'
import { cases, input, layouts, probe, replaceOnce } from './files.mjs'

const app = 'dev.domport.playground'
withSimulator('P14', ({out,project,sim,test,sha,runner})=>{
  // Copy the released buffer in the staged test app, immediately before handing
  // those same bytes to its real main-thread decoder. No artificial mount API.
  const deliver = 'deliver(.batch(generation: generation, data: bytes))'
  replaceOnce(join(project,'platforms/ios/Runtime/DocumentThread.swift'),deliver,String.raw`
        let output = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let revision = bytes.withUnsafeBytes { UInt64(littleEndian: $0.loadUnaligned(fromByteOffset: 32, as: UInt64.self)) }
        try! bytes.write(to: output.appendingPathComponent("mount-\(generation)-\(revision).bin"), options: .withoutOverwriting)
        ` + deliver)
  const absent = () => {
    const apps = JSON.parse(execFileSync('plutil',['-convert','json','-o','-','-'],
      {input:sim('listapps')}))
    assert.ok(!Object.hasOwn(apps,app),'Test application remains installed')
  }
  let binaryHash, device
  const installs = []
  for (const {name,method,filename} of cases) {
    absent()
    const run = test(name,[method],'RuntimeUITests/'+method)
    device = run.device
    const bundle = sim('get_app_container',app,'app')
    const data = join(sim('get_app_container',app,'data'),'Documents')
    const binary = join(bundle,'DomportPlayground.debug.dylib')
    const hash = digest(readFileSync(binary))
    assert.equal(hash,binaryHash ?? hash)
    binaryHash = hash
    const symbols = xc('nm','-gj',binary).split('\n').filter(s=>s.startsWith('_dp_'))
    for (const symbol of ['create','load','last_width_read','flush','release_buffer','ack','click','close']) {
      assert.ok(symbols.includes('_dp_'+symbol),'Missing runtime '+symbol)
    }
    writeFileSync(join(out,name+'-symbols.txt'),symbols.join('\n')+'\n')
    const bytes = readFileSync(join(bundle,filename))
    assert.ok(bytes.equals(input(name)),'Installed JavaScript differs from fixture')
    writeFileSync(join(out,filename),bytes)
    const path = join(out,name+'-trace.json')
    copyFileSync(join(data,'runtime-trace.json'),path)
    for (const [step,generation,revision] of layouts) {
      copyFileSync(join(data,'mount-'+generation+'-'+revision+'.bin'),join(out,name+'-'+step+'.bin'))
    }
    const events = JSON.parse(readFileSync(path))
    verifyCase(events,inputs.find(i=>i.name===name),{out,runner,sha,deviceId:device.deviceId})
    sim('uninstall',app)
    absent()
    installs.push({name, clean:true, removed:true, sha256:digest(bytes), tests:run.names})
  }
  probe(out,'ios',device.deviceId)
  return { installs, device:device.modelName, osBuild:device.osBuildNumber, abi:device.architecture, runtime:binaryHash }
})
