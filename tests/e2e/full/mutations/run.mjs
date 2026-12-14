// Each defect lives in a disposable detached clone. A clean control and a
// restored control bracket each group. Logs are kept even for invalid runs.
import assert from 'node:assert/strict'
import { spawnSync,execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute,join,relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseRust,parseNode,parseSwift,parseUIKit,parseJUnit,verdict,select,startupTarget,startupEvidence,startupBuilds } from './verdict.mjs'

import { assertSource,beforeRustControls,restoreSource,batches,checkOnly,sourcePatch } from './isolate.mjs'
import { verifyRollover } from './ime-evidence.mjs'

const root = realpathSync(fileURLToPath(new URL('../../../../',import.meta.url)))
const {values:{out,group,sha,ids,instruments,isolate,uikit,ime}} = parseArgs({options:{
  out:{type:'string'},sha:{type:'string'},group:{type:'string'},ids:{type:'string'},instruments:{type:'boolean'},isolate:{type:'boolean'},uikit:{type:'boolean'},ime:{type:'boolean'}
}})
assert([uikit,ime,instruments].filter(Boolean).length<=1, 'Select one catalog at a time')
const catalog=ime?'ime.mjs':uikit?'uikit.mjs':instruments?'instruments.mjs':'catalog.mjs'
const {cases,suites}=await import('./'+catalog)
const run = (cwd,cmd,...args)=>execFileSync(cmd,args,{cwd,encoding:'utf8',timeout:180000,maxBuffer:16<<20}).trim()
const git=(dir,...args)=>run(dir,'git',...args)
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
assert(/^[a-f0-9]{40}$/.test(sha) && git(root,'rev-parse','HEAD')===sha,'Expected the current commit')
assert.equal(git(root,'status','--porcelain','--untracked-files=no'),'')
assert(isAbsolute(out) && !existsSync(out),'Expected a fresh absolute output directory')
assert.equal(new Set(cases.map(c=>c.id)).size,cases.length)
const requested = ids?.split(',')
const active = cases.filter(c=>(!group || group===suites[c.suite].group) && (!requested || requested.includes(c.id)))
assert(active.length && (!requested || requested.length===active.length),'No such selection')
for (const c of active) {
  assert(/^[\w-]+$/.test(c.id) && c.test && c.defect && c.from && c.from!==c.to)
  if (instruments) {
    const suite=suites[c.suite]
    if (suite.startup) {
      const {name}=startupTarget(suite.command.at(-1))
      assert.equal(c.path,'tests/bench-startup/android/src/main/kotlin/dev/domport/bench/'+name+'.kt')
    }
    assert([
      'tests/performance/android/src/main/java/dev/domport/performance/CallbackTimes.java',
      'tests/performance/android/src/main/java/dev/domport/performance/DisplayModes.java',
      'tests/performance/android/src/main/java/dev/domport/performance/ExtraLabels.java',
      'tests/performance/android/src/main/java/dev/domport/performance/FontStack.java',
      'tests/performance/android/cadence.mjs',
      'tests/performance/engine/accounting.mjs',
      'tests/performance/android/index.mjs','tests/performance/android/observe-fonts.js',
      'tests/performance/web/visual.mjs','tests/performance/web/calibration.mjs',
      'tests/performance/android/control.mjs',
      'tests/conformance/inventory.mjs',
      'tests/lifecycle/verify.mjs','tests/lifecycle/article.js',
      'tests/scroll/android/gesture.mjs',
      'tests/scroll/android/sender.mjs',
      'tests/scroll/android/terminal.mjs',
      'tests/bench-startup/android/src/main/kotlin/dev/domport/bench/TapSequence.kt',
      'tests/bench-startup/android/src/main/kotlin/dev/domport/bench/FrameTimeline.kt',
      'tests/scroll/android/stops.mjs',
      'tests/url/hosts/markers.mjs',
      'platforms/ios/RuntimeTests/ui-install.mjs','tests/e2e/render/xcode.mjs','tests/e2e/render/report.mjs',
      'tests/e2e/full/receipts.mjs','tests/e2e/full/partial.mjs','tests/e2e/full/arm64.mjs',
      'tests/e2e/full/mutations/isolate.mjs','tests/e2e/full/mutations/verdict.mjs',
      'tests/e2e/full/remote.mjs',
      'tests/e2e/remote/surface.mjs','tests/e2e/remote/scroll-window.mjs',
      'tests/e2e/remote/android/mailbox.mjs',
      'tests/e2e/remote/request_probe.rs','tests/e2e/remote/send_probe.rs','tests/e2e/remote/stage.mjs',
      'tests/e2e/remote/page.rs',
      'tests/e2e/wordpress/verify.mjs','tests/e2e/wordpress/diagnostics.mjs','tests/e2e/wordpress/walk.mjs',
      'tests/e2e/wordpress/transitions.mjs','tests/e2e/wordpress/recordings.mjs',
      'tests/performance/ios/instruments.mjs',
      'tests/performance/ios/scenes/verify.mjs',
      'tests/bench-startup/android/control.mjs','tests/bench-startup/verify.mjs',
      'tests/bench-startup/progress.mjs','tests/bench-startup/archive.mjs',
      'tests/ordering/validate.mjs','tests/sites/wordpress/module-order.mjs','tests/sites/wordpress/browser.mjs',
      'tests/harness/wordpress.mjs','tests/sites/wordpress/verify.mjs',
      'tests/sites/wordpress/gateway.mjs','tests/performance/scenes/verify.mjs','tests/performance/scenes/journal.mjs',
      'tests/e2e/full/interaction/verify.mjs','tests/e2e/full/interaction/index.mjs',
      'tests/e2e/full/interaction/gboard.mjs',
      'tests/performance/android/src/main/java/dev/domport/performance/PageRead.java'].includes(c.path), 'Unsupported instrument target '+c.id+' in '+c.path)
  } else {
    // The pinned QuickJS compiler is part of the product. Limit mutations
    // there to its compilation flags, never the embedded test programs.
    if (c.path==='crates/domport-runtime/build.rs') {
      assert.equal(c.from,'qjs::JS_EVAL_TYPE_GLOBAL | qjs::JS_EVAL_FLAG_STRICT | qjs::JS_EVAL_FLAG_COMPILE_ONLY')
      assert.equal(c.to,'qjs::JS_EVAL_TYPE_GLOBAL | qjs::JS_EVAL_FLAG_COMPILE_ONLY')
    } else if (c.path !== 'contracts/rust/mount.rs') assert(/^(?:crates\/[^/]+\/src|packages|examples|platforms)\//.test(c.path))
    assert(!c.path.split('/').some(dir=>['..','.','test','tests','__tests__','androidTest'].includes(dir)))
  }
  assert(!/\.(test|spec)\./i.test(c.path) && !/Tests?\.(swift|kt)$/.test(c.path))
}
mkdirSync(out,{recursive:true})
const save=(file,data)=>writeFileSync(join(out,file),data,{flag:'wx'})
const json=(file,data)=>save(file,JSON.stringify(data,null,2)+'\n')
json('plan.json',{sha,group,requested,isolate,total:cases.length,cases:active,
  commands:Object.fromEntries([...new Set(active.map(c=>c.suite))].map(k=>[k,suites[k].command]))})
const temp = realpathSync(mkdtempSync(join(tmpdir(),'domport-mutations-')))
const project = join(temp,'project')
const results=[]
const keys = [...new Set(active.map(c=>c.suite))]

let simulator
function execute(suite,key) {
  const [cmd,...args]=suite.command
  const junit=suite.startup ? 'tests/bench-startup/android/build/tap/app-build/test-results/testReleaseUnitTest' :
    'platforms/android/host/build/test-results/testDebugUnitTest'
  if (suite.format==='junit') rmSync(join(project,junit),{recursive:true,force:true})
  const destination = suite.ime ? {DOMPORT_MUTATION_IME:join(out,key+'-ime')} : suite.uikit ? {
    DOMPORT_MUTATION_SIM: simulator,
    DOMPORT_MUTATION_DERIVED: join(temp,'derived'),
    DOMPORT_MUTATION_RESULT: join(out,key+'.xcresult')
  } : {}
  const started=new Date().toISOString()
  const result=spawnSync(cmd,args,{cwd:project,encoding:'utf8',maxBuffer:64<<20,timeout:900000,
    env:{...process.env,...destination,CARGO_TERM_COLOR:'never',CARGO_INCREMENTAL:'0',RUST_BACKTRACE:'0',NO_COLOR:'1'}})
  const log = (result.stdout??'')+'\n'+(result.stderr??'')
  save(key+'.log',log)
  let parsed, native
  if (suite.ime) {
    parsed=parseNode(log)
    const target=destination.DOMPORT_MUTATION_IME
    const fixture=hash(readFileSync(join(project,'tests/ime/assets/fixture.js')))
    const proof=verifyRollover(target,git(project,'rev-parse','HEAD'),fixture)
    native=proof.record
    assert.equal(result.status,proof.failed?1:0)
  } else if (suite.uikit) {
    const data=JSON.parse(run(project,'xcrun','xcresulttool','get','test-results','tests',
      '--path',destination.DOMPORT_MUTATION_RESULT))
    json(key+'-xcresult.json',data)
    native={simulator,digest:hash(JSON.stringify(data))}
    parsed=parseUIKit(log,data,simulator)
  } else if (suite.format==='junit') {
    // The directory is cleared before every invocation. Never accept stale
    // Gradle XML after a failed compilation or a vanished test process.
    const data=JSON.parse(run(project,'python3','tests/e2e/full/mutations/junit.py',junit))
    json(key+'-junit.json',data)
    parsed=parseJUnit(data,suite.classes)
    if (suite.startup) native=startupEvidence(log,parsed,suite.command.at(-1),result.status)
  } else if (suite.format==='swift') parsed=parseSwift(log)
  else parsed=suite.group==='rust'?parseRust(log):parseNode(log)
  const report={command:suite.command,native,started,finished:new Date().toISOString(),log:key+'.log',sha256:hash(log),
    exit:result.status,error:result.error?.message,signal:result.signal,testFailure:suite.group==='rust'?101:suite.uikit?65:1,...parsed}
  json(key+'.json',{...report,rows:parsed.rows.map(({name,ok,assertion})=>({name,ok,assertion}))})
  assert.equal(git(project,'status','--porcelain','--untracked-files=no'),'','Tests changed tracked sources')
  return report
}

function exercise(key,{suite,label,name,mutants}) {
  const controls={before:label+'-before',after:label+'-after'}
  console.log('Baseline',label,mutants.length)
  assert.equal(git(project,'rev-parse','HEAD'),sha)
  const before=execute(suite,controls.before)
  checkOnly(before,name)
  if (!before.complete || before.exit!==0 || before.rows.some(r=>!r.ok)) {
    for (const test of mutants) results.push({id:test.id,suite:key,status:'INVALID',reason:'failed baseline',before:controls.before})
    console.error('Invalid baseline',key)
    return
  }
  const observations=[]
  for (const test of mutants) {
    const {id,path,from,to}=test
    const file=join(project,path)
    assert.equal(relative(project,realpathSync(file)),path)
    assert.equal(git(project,'rev-parse','HEAD'),sha)
    const original=readFileSync(file,'utf8')
    assertSource(original,test)
    const source=original.replace(from,()=>to)
    let mutant
    try {
      writeFileSync(file,source)
      // A trailing blank context line is " \n" in a unified diff. Trimming
      // command output corrupts that hunk even when the mutant compiled.
      const patch=sourcePatch(project,path)
      assert.equal(git(project,'diff','--name-only'),path)
      save(id+'.patch',patch)
      execFileSync('git',['apply','--cached','--whitespace=error','-'],
        {cwd:project,input:patch,timeout:180000})
      git(project,'diff','--exit-code','--',path)
      // A private commit gives native and build tooling a truthful source ID.
      const tree=git(project,'write-tree')
      const commit=git(project,'-c','user.name=Domport mutation runner','-c','user.email=mutation@localhost',
        'commit-tree',tree,'-p',sha,'-m','Isolated fault '+id)
      git(project,'checkout','--quiet','--detach',commit)
      assert.equal(git(project,'rev-parse','HEAD'),commit)
      assert.equal(git(project,'diff','--name-only',sha,commit),path)
      assert.equal(hash(readFileSync(file)),hash(source))
      mutant=execute(suite,id)
      checkOnly(mutant,name)
      observations.push({id,mutant,commit,tree,beforeSource:hash(original),mutantSource:hash(source),patch:hash(patch),
        test:test.test,defect:test.defect,expect:test.expect})
      console.log(id,mutant.exit,mutant.rows.filter(r=>!r.ok).map(r=>r.name).join(','))
    } finally {
      restoreSource((...args)=>git(project,...args),sha,path)
      assert.equal(hash(readFileSync(file)),hash(original))
    }
  }
  assert.equal(git(project,'rev-parse','HEAD'),sha)
  const after=execute(suite,controls.after)
  checkOnly(after,name)
  for (const {mutant,...record} of observations) {
    if (suite.startup) startupBuilds(before.native,mutant.native,after.native)
    const result={...record,suite:key,...controls,...verdict(before,mutant,after,record.test,record.expect)}
    json(record.id+'-result.json',result)
    results.push(result)
  }
}

try {
  run(temp,'git','clone','--quiet','--shared','--no-checkout','--no-tags',root,project)
  git(project,'remote','remove','origin')
  git(project,'checkout','--quiet','--detach',sha)
  for (const test of active) {
    const file=join(project,test.path)
    assert.equal(relative(project,realpathSync(file)),test.path)
    const source=readFileSync(file,'utf8')
    assertSource(source,test)
    if (instruments && test.path.endsWith('.rs')) {
      // The inline test modules are controls, never mutation targets.
      assert(beforeRustControls(source,test.from),'Mutation reaches Rust controls for '+test.id)
    }
  }
  // Several Rust integration tests spawn real JS fixture servers. Give
  // filtered and full runs the same locked dependencies before any control.
  run(project,'pnpm','install','--offline','--ignore-scripts','--frozen-lockfile')
  if (uikit) {
    simulator=run(project,'xcrun','simctl','create','Domport-Mutations-'+process.pid,
      'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro','com.apple.CoreSimulator.SimRuntime.iOS-26-5')
    assert.match(simulator,/^[a-f0-9-]{36}$/i)
    save('boot.log',run(project,'xcrun','simctl','bootstatus',simulator,'-b'))
  }
  for (const key of keys) {
    const discovery=isolate ? execute(suites[key],key+'-inventory') : null
    const mutants=active.filter(c=>c.suite===key)
    for (const batch of batches(key,suites[key],mutants,discovery)) exercise(key,batch)
    json(key+'-checkpoint.json',{sha,complete:results.length,results:results.filter(r=>r.suite===key)})
  }
  assert.equal(git(project,'rev-parse','HEAD'),sha)
  assert.equal(git(project,'status','--porcelain','--untracked-files=no'),'')
  assert.equal(results.length,active.length)
  const counts=Object.fromEntries(['KILLED','SURVIVED','INVALID'].map(s=>[s,results.filter(r=>r.status===s).length]))
  const status=counts.KILLED===active.length?'PASS':'FAIL'
  const selected=select(results)
  json('result.json',{sha,status,isolate,total:cases.length,executed:active.length,counts,selected,results})
  console.log(status,sha,counts,selected.length,'selected tests')
  if (status!=='PASS') process.exitCode=1
} finally {
  try {
    if (simulator) {
      spawnSync('xcrun',['simctl','shutdown',simulator],{timeout:60000})
      run(root,'xcrun','simctl','delete',simulator)
    }
  } finally { rmSync(temp,{recursive:true,force:true}) }
}
