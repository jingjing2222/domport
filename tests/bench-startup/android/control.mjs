import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { readFileSync,appendFileSync } from 'node:fs'
import { build } from './build.mjs'
import { applicationId,Unavailable } from '../../e2e/full/devices/identity.mjs'
import { withPhysicalApp,inspectDevice } from '../../e2e/full/devices/index.mjs'

const component='dev.domport.bench.MainActivity'
const escape=s=>s.replace(/[.*+?^$()|[\]\\]/g,'\\$&')
export function pss(text) {
  // A single meminfo report may contain both the table and the app summary.
  // Both describe the same PSS. Do not turn a truncated token into a sample.
  const seen=new Set()
  let bytes=null
  for(const line of text.split(/\r?\n/)){
    const header=line.match(/^[ \t]*TOTAL[ \t]+(?:(PSS):[ \t]*|(?=[\d,]))/)
    if(!header)continue
    const rest=line.slice(header[0].length)
    const value=rest.split(/[ \t]/,1)[0]
    if(seen.has(header[1])||/\bTOTAL[ \t]+PSS:/.test(rest))return null
    if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value))return null
    const count=Number(value.replaceAll(',',''))*1024
    if(!Number.isSafeInteger(count)||count<=0||bytes!==null&&count!==bytes)return null
    seen.add(header[1])
    bytes=count
  }
  return bytes
}

// Only attribute a renderer process with a live service binding back to
// this exact application. Never ingest another app's memory or identifiers.
export function webChildren(list,appId,pid) {
  applicationId(appId)
  assert(Number.isSafeInteger(pid)&&pid>0)
  const user=new RegExp('Client AppBindRecord\\{[^\\n]*?ProcessRecord\\{[^{}\\n]*?\\s'+pid+':'+escape(appId)+'/')
  const children=new Set()
  let ambiguous=false
  if(!list.includes('ACTIVITY MANAGER SERVICES'))return null
  const blocks=list.split(/^\s*\*\s+ServiceRecord\{/m).slice(1)
  for(const block of blocks) {
    if(!user.test(block)||!/(?:SandboxedProcessService|PrivilegedProcessService)/.test(block))continue
    const owner=block.match(/\bapp=ProcessRecord\{[^{}\n]*?\s(\d+):([^/\n]+)\//)
    if(!owner||Number(owner[1])===pid){ambiguous=true;continue}
    const id=Number(owner[1])
    if(!Number.isSafeInteger(id)||id<=0){ambiguous=true;continue}
    children.add(id)
  }
  return ambiguous?null:[...children].sort((a,b)=>a-b)
}

function defaultFocus(list) {
  const displays=list.split(/^\s*Display: mDisplayId=/m).slice(1).filter(s=>/^0\b/.test(s))
  if(displays.length!==1)return null
  const matches=[...displays[0].matchAll(/^\s*mCurrentFocus=([^\n]*)$/gm)]
  if(matches.length!==1)return null
  return /^Window\{[^{}\n]*\s([^\s{}]+\/[^\s{}]+)\}$/.exec(matches[0][1].trim())?.[1] ?? null
}

export function focused(list,appId) {
  applicationId(appId)
  return defaultFocus(list)===appId+'/'+component
}

// A physical series may run for hours. Between fresh processes a person
// can switch to a different app. Do not launch over it or log its identity.
export function launcherFocused(list,home) {
  const match=/^([a-zA-Z]\w*(?:\.\w+)+)\/(\.?[\w.$]+)$/.exec(home.trim().split(/\r?\n/).at(-1))
  if(!match)return false
  const [,pkg,activity]=match
  const current=defaultFocus(list)
  const full=activity.startsWith('.')?pkg+activity:activity
  return current===pkg+'/'+full || full.startsWith(pkg+'.')&&current===pkg+'/'+full.slice(pkg.length)
}

// Keep both ownership checks inside each batch. Acquiring a new
// transport for each command can exceed the 500 ms collection window.
function snapshots(shell,appId,pid) {
  assert(Number.isSafeInteger(pid)&&pid>0)
  const marker='__DOMPORT_MEMORY_BOUNDARY__'
  // Admission already proved a unique PID by package name. Check that
  // exact process on both sides of each measurement without enumerating
  // every process again. Only argv[0] is read and nothing is echoed.
  const owner=`IFS= read -r -d '' dp_memory_owner < /proc/${pid}/cmdline && [ "$dp_memory_owner" = "${appId}" ] || exit 11`
  return async ids=>{
    const script=[owner]
    for (const id of ids) {
      assert(Number.isSafeInteger(id)&&id>0)
      script.push('dumpsys meminfo --local '+id+' || exit 12','echo '+marker)
    }
    script.push('dumpsys activity services '+appId+' || exit 13',owner)
    const parts=(await shell(script.join('\n'))).split(marker)
    if(parts.length!==ids.length+1)throw new Unavailable('Incomplete Android PSS snapshot')
    const services=parts.pop()
    return {values:parts.map(pss),ids:webChildren(services,appId,pid)}
  }
}

// Scene evidence requires two independently observed binding lists bracketing
// all samples. Never return a raw PID or a service inventory to the archive.
export async function readSceneMemory(shell,appId,pid,label) {
  assert.match(appId,/^dev\.domport\.performance\.r[a-f0-9]{16,64}$/)
  const snapshot=snapshots(shell,appId,pid)
  const {ids:first}=await snapshot([])
  const {ids:last,values:[self,...children]}=await snapshot([pid,...(first??[])])
  return {first:first?.map(label),last:last?.map(label),self,children}
}

export function openSceneMemory(serial,appId) {
  assert.match(appId,/^dev\.domport\.performance\.r[a-f0-9]{16,64}$/)
  const channel=memoryChannel(serial)
  return {close:channel.close,read:(pid,label)=>readSceneMemory(channel.run,appId,pid,label)}
}

// WebView uses two batches. Single-process hosts need only one.
export async function readMemory(shell,appId,pid,host,key,primed) {
  assert.match(appId,/^dev\.domport\.startup\.r[a-f0-9]{16,64}$/)
  const snapshot=snapshots(shell,appId,pid)
  // Collect an initial binding list before reading any WebView memory.
  // The next list must identify the same renderers after all PSS reads.
  const web=host==='webview'
  const ids=web?(await snapshot([])).ids:[]
  const current=await snapshot([pid,...(ids??[])])
  const [self,...values]=current.values
  const children=values.filter(value=>value!==null)
  const stable=ids!==null&&current.ids!==null&&current.ids.length===ids.length&&
    current.ids.every((id,i)=>id===ids[i])
  let complete=stable&&self!==null&&children.length===values.length
  if(web&&key==='settled'&&!ids?.length)complete=false
  if(key==='idle'&&!primed&&ids?.length)complete=false
  return {self,children:stable?children:[],complete}
}

// Keep the USB transport open during the run. Only the fixed commands in
// snapshots enter this channel. The phone supplies no command text.
function memoryChannel(serial) {
  const proc=spawn('adb',['-s',serial,'shell','-T','sh'],{stdio:['pipe','pipe','ignore']})
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})
  const reader=lines[Symbol.asyncIterator]()
  let stopped=false
  const close=()=>{
    if(stopped)return
    stopped=true
    lines.close()
    proc.stdin.destroy()
    proc.kill()
  }
  proc.on('error',close)
  proc.stdin.on('error',close)
  return {close,async run(script) {
    if(stopped)throw new Unavailable('Android PSS transport unavailable')
    const end='DOMPORT_END_'+randomBytes(16).toString('hex')
    const timer=setTimeout(close,15000)
    try {
      proc.stdin.write(script+'\necho '+end+'\n')
      let text=''
      while(!stopped) {
        const {value,done}=await reader.next()
        if(done)break
        if(value===end)return text
        text+=value+'\n'
        if(text.length>12<<20)break
      }
      throw new Unavailable('Android PSS snapshot interrupted')
    } finally {clearTimeout(timer)}
  }}
}

// One launch, one command. A failed command may already have delivered
// input. Consume its slot before dispatch so it cannot be repeated.
export function tapCommand(index,now=process.hrtime.bigint) {
  assert(Number.isSafeInteger(index)&&index>=0)
  let used=false,acknowledged=false,sealed=false,queued=false
  // Record only the host side of this slot. These timestamps cannot be
  // subtracted from the Activity clock, and a write does not prove delivery.
  const events=[]
  const mark=phase=>events.push([phase,now().toString()])
  return {
    issue(id,send) {
      assert.equal(id,index,'Wrong tap trial')
      assert(!used,'Duplicate tap command')
      used=true
      mark('request')
      let started=false
      try {
        send(()=>{
          assert(!started,'Duplicate input command')
          started=true
          mark('input')
        })
        assert(started,'No input command')
      } catch(error) {
        mark(started?'input-failed':'preflight-failed')
        throw error
      }
      acknowledged=true
      mark('returned')
      return {tapIndex:index}
    },
    queued(id) {
      assert(id===index && acknowledged && !queued && !sealed,'Invalid tap reply')
      queued=true
      mark('reply-queued')
    },
    finish(row) {
      assert(!sealed,'Duplicate tap result')
      assert.equal(row.trial.index,index,'Wrong tap result')
      // Even a malformed result for this slot must prevent a later command.
      used=true
      sealed=true
      mark(row.status==='PASS'?'row-pass-claim':'row-fail')
      if(row.status==='PASS'){
        assert(acknowledged,'No successful tap command')
        assert(queued,'No queued tap reply')
      }
    },
    receipt() {return {index,events:structuredClone(events)}}
  }
}

// The app's recorded tap is authoritative for delivery. The host journal
// records dispatch only, including a partial request when no row arrives.
export async function recordDispatch(out,sha,tap,execute) {
  let completed=false
  try {
    await execute()
    completed=true
  } finally {
    try {
      const receipt=tap.receipt()
      appendFileSync(join(out,'android-tap-commands.jsonl'),
        JSON.stringify({sha,...receipt})+'\n',{mode:0o600,flag:receipt.index===0?'ax':'a'})
    } catch(error) {
      if(completed)throw error
      // A full disk or failed write must not replace the original error.
      console.error('Could not preserve Android command history')
    }
  }
}

export function reply(socket,result,tap) {
  socket.write(JSON.stringify({ok:true,...result})+'\n')
  if(Object.hasOwn(result,'tapIndex'))tap.queued(result.tapIndex)
}

function bridge(serial,appId) {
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
  return {adb,command,own,
    reset() {
      // This bridge only exists inside an exclusively owned installation
      // whose randomly generated ID was absent before the run.
      assert.match(appId,/^dev\.domport\.startup\.r[a-f0-9]{16,64}$/)
      assert.equal(command('pm','clear',appId),'Success','Could not reset private trial data')
    },
    tap(pid,x,y,start) {
      own(pid)
      if(!focused(command('dumpsys','window','displays'),appId))
        throw new Unavailable('Only the focused benchmark activity can receive a tap')
      // This is the center of the leftmost 64 CSS px, including any safe-area
      // offset. Fail if the trial asks to interact outside the button area.
      assert(Number.isInteger(x)&&Number.isInteger(y)&&x>12&&x<280&&y>12&&y<500,'Invalid input geometry')
      start()
      command('input','-d','0','tap',String(x),String(y))
    }
  }
}

async function rehearsal(io,appId,artifact,run) {
  assert.equal(io.command('getprop','ro.kernel.qemu'),'1')
  assert.equal(io.command('getprop','ro.product.cpu.abi'),'arm64-v8a')
  assert(!io.command('pm','list','packages',appId).split(/\r?\n/).includes('package:'+appId))
  assert.match(io.adb('install','-t',artifact),/Success/)
  try {
    await run({launch:()=>assert.match(io.command('am','start','-n',appId+'/'+component),/^Starting: Intent/m)})
  }finally{assert.match(io.adb('uninstall',appId),/Success/)}
}

export async function runAndroid({out,assets,sha,physical,appId,onBatch,onRow}) {
  applicationId(appId)
  assert.match(appId,/^dev\.domport\.startup\.r[a-f0-9]{16,64}$/)
  const plan=JSON.parse(readFileSync(join(assets,'plan.json')))
  assert.equal(plan.sha,sha)
  assert.equal(plan.physical,physical)
  const serial=physical?process.env.DOMPORT_ANDROID_DEVICE:process.env.ANDROID_SERIAL
  if(physical) {
    const device=inspectDevice('android')
    if(!device.available)throw new Unavailable(device.reason)
  }else assert.match(serial??'',/^emulator-\d+$/)
  const io=bridge(serial,appId)
  const nonce=randomBytes(32).toString('hex')
  let next=0,received=0,child=0,remote,channel,tap
  let pending=[]
  async function handle(message) {
    const {op,pid,data}=message
    assert.equal(message.nonce.length,nonce.length)
    assert(timingSafeEqual(Buffer.from(message.nonce),Buffer.from(nonce)))
    if(op==='ready'){
      assert.equal(child,0)
      assert.equal(data.sha,sha)
      assert.equal(data.count,plan.trials.length)
      io.own(pid)
      child=pid
      assert.equal(data.emptyRoot,true,'Reused trial profile')
      return {index:next}
    }
    assert(child>0&&pid===child)
    if(op==='retired') {
      assert.equal(data.count,next)
      if(next===plan.trials.length)assert(!pending.length)
      return {retired:true}
    }
    assert(next<plan.trials.length)
    const trial=plan.trials[next]
    assert.equal(op==='row'?data.trial.index:data.index,next)
    if(op==='memory') {
      assert(['idle','settled'].includes(data.key)&&trial.host===data.host)
      return {measurement:await readMemory(channel.run,appId,pid,trial.host,data.key,trial.scenario==='url-warm')}
    }
    if(op==='tap')return tap.issue(data.index,start=>io.tap(pid,data.x,data.y,start))
    assert.equal(op,'row')
    assert.equal(data.sha,sha)
    assert.deepEqual(data.trial,trial)
    tap.finish(data)
    appendFileSync(join(out,'android-trials.jsonl'),JSON.stringify(data)+'\n',{mode:0o600})
    onRow(data)
    pending.push(data)
    received++
    next++
    if(plan.trials[next]?.cell!==trial.cell){
      await onBatch(pending)
      pending=[]
    }
    return {index:trial.index}
  }
  // Open the host end after launch. This uses a single forwarded local
  // socket. No device request can select or connect to a host TCP port.
  const endpoint='localabstract:dpbench.'+sha.slice(0,8)+'.'+appId.split('.').at(-1)
  const {artifact,binary,archive}=await build({out,assets,sha,appId,nonce})
  const execute=async session=>{
    child=0
    const index=next
    await session.launch()
    const timeout=performance.now()+90000
    while(!child&&performance.now()<timeout){
      const socket=createConnection({port:Number(remote),host:'127.0.0.1'})
      socket.setTimeout(90000,()=>socket.destroy(new Unavailable('Timed out at startup record '+next)))
      const reader=createInterface({input:socket,crlfDelay:Infinity})
      try {
        socket.write(nonce)
        for await(const line of reader) {
          assert(line.length<=262144)
          const result=await handle(JSON.parse(line))
          reply(socket,result,tap)
          if(result.retired){
            assert.equal(next,index+1,'App did not complete one trial')
            return
          }
        }
      } catch(error){
        if(child||!['ECONNRESET','EPIPE','ECONNREFUSED'].includes(error.code))throw error
      } finally {
        reader.close()
        socket.destroy()
      }
      if(child)throw new Unavailable('Benchmark disconnected at startup record '+next)
      await delay(200)
    }
    throw new Unavailable('Android benchmark did not announce readiness')
  }
  const run=async session=>{
    channel=memoryChannel(serial)
    remote=io.adb('forward','--no-rebind','tcp:0',endpoint)
    assert.match(remote,/^\d+$/)
    const home=physical?io.command('cmd','package','resolve-activity','--brief','-a',
      'android.intent.action.MAIN','-c','android.intent.category.HOME'):null
    while(next<plan.trials.length) {
      // A warm URL primes its own profile inside this fresh process.
      // Process launch and private data reset precede the measured entry.
      if(next)io.reset()
      if(physical){
        const deadline=performance.now()+4000
        while(!launcherFocused(io.command('dumpsys','window','displays'),home)){
          if(performance.now()>=deadline)
            throw new Unavailable('Android home screen unavailable before startup record '+next)
          await delay(200)
        }
      }
      tap=tapCommand(next)
      await recordDispatch(out,sha,tap,()=>execute(session))
    }
  }
  try {
    if(physical)await withPhysicalApp({platform:'android',appId,sha,artifact,activity:component},run)
    else await rehearsal(io,appId,artifact,run)
    return {binary,archive,count:received}
  }finally{
    channel?.close()
    if(/^\d+$/.test(remote??'')&&io.adb('forward','--list').split(/\r?\n/).some(s=>
      s===serial+' tcp:'+remote+' '+endpoint))io.adb('forward','--remove','tcp:'+remote)
  }
}
