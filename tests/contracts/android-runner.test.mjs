import test from 'node:test'
import assert from 'node:assert/strict'
import {androidImage,runners} from '../harness/evidence.mjs'

test('hosted x86 smoke runs require the right image and can never satisfy an acceptance stage', () => {
  const saved = {...process.env}
  try {
    const hosted={stage:'integration',abi:'x86_64',screen:'Physical size: 1080x2400',
      density:'Physical density: 420',osBuild:'google/sdk_gphone64_x86_64/emu64xa:16/BE2A.250530.026.F3/13894323:userdebug/dev-keys'}
    process.env.GITHUB_ACTIONS='true'
    process.env.RUNNER='github-Linux-X64'
    assert.equal(androidImage(hosted).smoke,true)
    for(const stage of ['fast','w13','candidate','main',undefined]) assert.throws(()=>androidImage({...hosted,stage}))
    for(const change of [{abi:'arm64-v8a'},{screen:'1080x2424'},{density:'Physical density: 400'},
      {osBuild:hosted.osBuild.replace(':16/',':15/')},{osBuild:'unknown'}])assert.throws(()=>androidImage({...hosted,...change}))
    process.env.RUNNER='local-arm64'
    assert.throws(()=>androidImage(hosted))
    for(const p of runners.android.avdImages){
      const pinned={stage:'candidate',abi:p.abi,screen:'Physical size: '+p.screen,
        density:'Physical density: '+p.dpi,osBuild:p.fingerprint}
      assert.equal(androidImage(pinned),p)
      assert.throws(()=>androidImage({...pinned,abi:'x86_64'}))
    }
  }finally{
    for(const k of ['GITHUB_ACTIONS','RUNNER']){
      if(saved[k]===undefined)delete process.env[k]
      else process.env[k]=saved[k]
    }
  }
})
