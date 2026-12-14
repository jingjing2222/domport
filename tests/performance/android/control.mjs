import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { applicationId,Unavailable } from '../../e2e/full/devices/identity.mjs'
import { launcherFocused, openSceneMemory } from '../../bench-startup/android/control.mjs'
import { withPhysicalApp,inspectDevice } from '../../e2e/full/devices/index.mjs'

const component='dev.domport.performance.MainActivity'
const escape=s=>s.replace(/[.*+?^$()|[\]\\]/g,'\\$&')
export function focused(list,appId) {
  applicationId(appId)
  const displays=list.split(/^\s*Display: mDisplayId=/m).slice(1).filter(s=>/^0\b/.test(s))
  if(displays.length!==1)return false
  const matches=[...displays[0].matchAll(/^\s*mCurrentFocus=([^\n]*)$/gm)]
  if(matches.length!==1)return false
  return new RegExp('^Window\\{[^{}\\n]*\\s'+escape(appId)+'/'+escape(component)+'\\}$').test(matches[0][1].trim())
}

function bridge(serial,appId) {
  const key=randomBytes(32)
  const label=pid=>createHmac('sha256',key).update(String(pid)).digest('hex')
  const adb=(...args)=>{
    const result=spawnSync('adb',['-s',serial,...args],{encoding:'utf8',timeout:60000,maxBuffer:12<<20})
    if(result.error||result.status!==0)throw new Unavailable('Android device operation unavailable ('+args.slice(0,args[0]==='shell'?2:1).join(' ')+', status '+(result.error?.code??result.status)+')')
    return result.stdout.trim()
  }
  const command=(...args)=>adb('shell',...args)
  const own=pid=>{
    assert(Number.isSafeInteger(pid)&&pid>0)
    if(command('pidof',appId)!==String(pid))throw new Unavailable('The benchmark lost its process')
  }
  let channel
  return {adb,command,own,
    close:()=>channel?.close(),
    reset() {
      // This bridge only exists inside an exclusively owned installation
      // whose randomly generated ID was absent before the run.
      assert.match(appId,/^dev\.domport\.performance\.r[a-f0-9]{16,64}$/)
      assert.equal(command('pm','clear',appId),'Success','Could not reset private trial data')
    },
    async memory(pid,host,key,primed) {
      channel??=openSceneMemory(serial,appId)
      const sample=await channel.read(pid,label)
      return processSample({...sample,host,key,primed})
    },
    input(pid,gesture) {
      own(pid)
      if(!focused(command('dumpsys','window','displays'),appId))
        throw new Unavailable('Only the focused measurement activity can receive input')
      command('input','-d','0',...gesture.map(String))
    }
  }
}

export function processSample({first,last,self,children,host,key,primed}) {
  const attributed=Boolean(first&&last&&first.length===last.length&&first.every((pid,i)=>pid===last[i]))
  const expected=host==='webview'&&(key==='settled'||primed)
  const complete=attributed&&children.length===first.length&&
    (host==='webview'&&primed&&key==='idle'||expected===(first.length>0))&&
    [self,...children].every(n=>Number.isSafeInteger(n)&&n>0)
  return {self,children,complete,attributed,boundBefore:first?.length??null,boundAfter:last?.length??null,
    bindingsBefore:first??null,bindingsAfter:last??null}
}

export function device({platform,physical,stage}) {
  assert.equal(platform,'android')
  if(physical===true) {
    const identity=inspectDevice('android')
    if(!identity.available)throw new Unavailable(identity.reason)
    return process.env.DOMPORT_ANDROID_DEVICE
  }
  assert.equal(physical,false)
  assert.equal(stage,'integration','Only explicit development rehearsals can use an emulator')
  const serial=process.env.ANDROID_SERIAL
  assert.match(serial??'',/^emulator-\d+$/)
  return serial
}

async function rehearsal(io,appId,artifact,run) {
  assert.equal(io.command('getprop','ro.kernel.qemu'),'1')
  assert.equal(io.command('getprop','ro.product.cpu.abi'),'arm64-v8a')
  assert.equal(io.command('pm','list','packages','-u',appId),'')
  assert.match(io.adb('install','-t',artifact),/Success/)
  try {
    await run({launch:()=>assert.match(io.command('am','start','-W','-n',appId+'/'+component),/^Status: ok$/m)})
  } finally {assert.match(io.adb('uninstall',appId),/Success/)}
}

// A read error after the handshake is a failed observation. Reconnect only
// while waiting for a freshly installed process to start its listening socket.
async function receive({port,io,nonce,sha,position,count,handle}) {
  const timeout=performance.now()+90000
  let child=null
  while(performance.now()<timeout) {
    const socket=createConnection({port:Number(port),host:'127.0.0.1'})
    socket.setTimeout(100000,()=>socket.destroy(new Unavailable('Measurement timed out')))
    const reader=createInterface({input:socket,crlfDelay:Infinity})
    try {
      socket.write(nonce)
      for await(const line of reader) {
        assert(line.length<=1<<20)
        const {op,pid,data,nonce:token}=JSON.parse(line)
        assert.equal(token.length,nonce.length)
        assert(timingSafeEqual(Buffer.from(token),Buffer.from(nonce)))
        let result
        if(op==='ready'){
          assert.equal(child,null)
          assert.equal(data.sha,sha)
          assert.equal(data.count,count)
          assert.equal(data.emptyRoot,true,'Unexpected private scene files')
          io.own(pid)
          child=pid
          result={position}
        }else{
          assert(child&&child===pid)
          result=await handle(op,data,io,pid)
        }
        socket.write(JSON.stringify({ok:true,...result})+'\n')
        if(result.retired)return
      }
    } catch(error) {
      if(child||!['ECONNRESET','EPIPE','ECONNREFUSED'].includes(error.code))throw error
    } finally {
      reader.close()
      socket.destroy()
    }
    if(child)throw new Unavailable('Android scene disconnected after launch')
    await delay(200)
  }
  throw new Unavailable('Android scene did not announce readiness')
}

// A busy handset is not a failed render. The outer archive records the
// interruption and the completed prefix, with no replacement launches.
export class SceneNotStarted extends Unavailable {
  constructor(){super('Home screen unavailable before Android scene')}
}

async function onLauncher(io,begin,waitMs=4000) {
  const home=io.command('cmd','package','resolve-activity','--brief','-a',
    'android.intent.action.MAIN','-c','android.intent.category.HOME')
  const deadline=performance.now()+waitMs
  while(!launcherFocused(io.command('dumpsys','window','displays'),home)){
    if(performance.now()>=deadline)throw new SceneNotStarted()
    await delay(200)
  }
  return begin()
}

export function physicalSession(io,install,connect,waitMs) {
  return onLauncher(io,()=>install(session=>
    connect(()=>onLauncher(io,()=>session.launch(),waitMs))),waitMs)
}

export async function withDevice({physical,sha,serial,appId,nonce,artifact,count},run) {
  applicationId(appId)
  assert.match(appId,/^dev\.domport\.performance\.r[a-f0-9]{16,64}$/)
  const endpoint='localabstract:dpperformance.'+sha.slice(0,8)+'.'+appId.split('.').at(-1)
  const io=bridge(serial,appId)
  let port
  const connect=async launch=>{
    port=io.adb('forward','--no-rebind','tcp:0',endpoint)
    assert.match(port,/^\d+$/)
    await run(async(position,handle)=>{
      if(position>0)io.reset()
      await launch()
      await receive({port,io,nonce,sha,position,count,handle})
    })
  }
  try {
    if(physical)await physicalSession(io,begin=>
      withPhysicalApp({platform:'android',appId,sha,artifact,activity:component},begin),connect)
    else await rehearsal(io,appId,artifact,session=>connect(()=>session.launch()))
  } finally {
    io.close()
    if(/^\d+$/.test(port??'')&&io.adb('forward','--list').split(/\r?\n/).some(s=>
      s===serial+' tcp:'+port+' '+endpoint))io.adb('forward','--remove','tcp:'+port)
  }
}
