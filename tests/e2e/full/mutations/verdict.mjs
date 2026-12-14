import assert from 'node:assert/strict'

// Compare the same named tests, including successful siblings. A build error,
// timeout or zero-test run cannot establish that a regression was caught.
export function parseRust(log) {
  const summary = [...log.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)]
  const rows = [...log.matchAll(/^test ([\w:]+) \.\.\. (ok|FAILED)$/gm)].map(([,name,result])=>{
    const detail = log.split('---- '+name+' stdout ----\n')[1]?.split(/\n---- |\nfailures:\n/)[0] ?? ''
    return {name, ok:result==='ok', assertion:/^(?:assertion (?:failed:|\x60.*\x60 failed)|called \x60Result::unwrap_err\(\)\x60 on an \x60Ok\x60 value)/m.test(detail),detail}
  })
  const valid = summary.length===1 && (summary[0][1]==='ok')===(summary[0][3]==='0')
  return parsed(valid ? summary[0].slice(2) : [],rows)
}

export function parseNode(log) {
  const rows = [...log.matchAll(/^(not ok|ok) \d+ - (.+)$/gm)].map(([line,result,name],i,all)=>{
    const detail = log.slice(all[i].index+line.length,all[i+1]?.index ?? log.length)
    // TAP indents diagnostic fields by two spaces. A nested expected.code
    // is data. A second exception name can be the error caught by an
    // assert.throws matcher, rather than the intended regression.
    const lines=detail.split(/\r?\n/)
    const end=lines.indexOf('  ...')
    const bounded=lines[1]==='  ---' && lines.lastIndexOf('  ---')===1 &&
      end>1 && end===lines.lastIndexOf('  ...')
    const fields=bounded?lines.slice(2,end):[]
    const codes=fields.filter(s=>s.startsWith('  code:'))
    const names=fields.filter(s=>s.startsWith('  name:'))
    const field=(key,value)=>{
      const hits=fields.filter(s=>s.startsWith('  '+key+':'))
      return hits.length===1 && hits[0]==="  "+key+": '"+value+"'"
    }
    // A regex mismatch can carry a second error field even when the
    // caught Error has no explicit name. Do not credit that exception.
    const errors=fields.filter(s=>s.startsWith('  error:'))
    const message=errors[0]?.slice('  error:'.length).trim()
    const blockHasText=()=>{
      for(const line of fields.slice(fields.indexOf(errors[0])+1)){
        if(!line.startsWith('    '))break
        if(line.trim())return true
      }
      return false
    }
    const hasMessage=message && message!=="''" && message!=='""' &&
      (!/^[|>][+-]?$/.test(message) || blockHasText())
    // A mismatched primitive can produce one AssertionError, even without
    // an actual field (throw undefined). Require the missing-call message.
    const operators=fields.filter(s=>s.startsWith('  operator:'))
    const expectsThrow=field('operator','throws')
    const matcher=operators.some(s=>/^  operator: ['"]?(throws|rejects)['"]?$/.test(s))
    const missingCall=!fields.some(s=>s.startsWith('  actual:')) && (
      (expectsThrow && /^(['"])Missing expected exception(?:\.|: .+)\1$/.test(message)) ||
      (expectsThrow && /^(['"])Missing expected exception \(AssertionError\)(?:\.|: .+)\1$/.test(message)) ||
      (field('operator','rejects') && /^(['"])Missing expected rejection(?:\.|: .+)\1$/.test(message)))
    const assertion=result==='not ok' && field('failureType','testCodeFailure') &&
      (!matcher || missingCall) &&
      errors.length===1 && Boolean(hasMessage) && codes.length===1 && names.length===1 &&
      /^  code: (['"]?)ERR_ASSERTION\1$/.test(codes[0]) &&
      /^  name: (['"]?)AssertionError\1$/.test(names[0])
    const missingThrows=assertion && expectsThrow &&
      field('error','Missing expected exception.')
    const missingRejection=assertion && field('operator','rejects') &&
      field('error','Missing expected rejection.')
    return {name,ok:result==='ok',assertion,missingThrows,missingRejection,detail}
  })
  const count = field=>{
    const matches = [...log.matchAll(new RegExp('^# '+field+' (\\d+)$','gm'))]
    return matches.length===1 ? matches[0][1] : undefined
  }
  const counts = ['pass','fail','skipped','cancelled','todo'].map(count)
  return parsed(Number(count('tests'))===rows.length ? counts : [],rows)
}

// Parse Swift Testing's serial result records. A thrown error, toolchain
// failure, truncated transcript or abort is not an expectation failure.
export function parseSwift(log) {
  const summaries=[...log.matchAll(/^[✔✘] Test run with (\d+) tests? in \d+ suites? (passed|failed) after /gm)]
  const starts=[...log.matchAll(/^◇ Test ([\w.]+\(\)) started\.$/gm)]
  const rows=[...log.matchAll(/^[✔✘] Test ([\w.]+\(\)) (passed|failed) after /gm)].map(([,name,status],i)=>{
    const detail=log.slice(starts[i]?.index,starts[i+1]?.index??log.length)
    const assertion=detail.split('\n').some(line=>line.startsWith('✘ Test '+name+' recorded an issue at ') &&
      /\.swift:\d+:\d+: Expectation failed:/.test(line))
    return {name,ok:status==='passed',assertion}
  })
  const failed=rows.filter(r=>!r.ok).length
  const valid=summaries.length===1 && Number(summaries[0][1])===rows.length &&
    (summaries[0][2]==='passed')===(failed===0) && starts.length===rows.length &&
    rows.every((r,i)=>r.name===starts[i][1])
  return parsed(valid?[rows.length-failed,failed]:[],rows)
}

// The Swift Testing transcript must identify the exact same executed
// methods as Xcode's result bundle on the pinned iOS simulator.
export function parseUIKit(log,report,simulator) {
  const result=parseSwift(log)
  const cases=[]
  function visit(node) {
    if (node.nodeType==='Test Case') cases.push(node)
    for (const child of node.children??[]) visit(child)
  }
  for (const node of report.testNodes) visit(node)
  const device=report.devices[0]
  const matches = report.devices.length===1 && device.deviceId===simulator &&
    device.modelName==='iPhone 17 Pro' && device.platform==='iOS Simulator' &&
    device.architecture==='arm64' && device.osBuildNumber==='23F77' && device.osVersion==='26.5' &&
    cases.length===result.rows.length && result.rows.every(row=>{
      const selected=cases.filter(item=>item.nodeIdentifier==='PaintOrderTests/'+row.name)
      return selected.length===1 && selected[0].result===(row.ok?'Passed':'Failed')
    })
  return matches ? result : parsed([],result.rows)
}

// Class and method form one identity. Reject partial Gradle reports,
// infrastructure exceptions, skips, mismatched totals and duplicate rows.
export function parseJUnit(suites,expected) {
  const rows=[]
  let valid=expected.length===suites.length && new Set(expected).size===expected.length
  for (const name of expected) {
    const group=suites.filter(s=>s.name===name)
    if (group.length!==1) { valid=false; continue }
    const [{tests,failures,errors,skipped,cases}]=group
    const failed=cases.filter(c=>c.failure!==null)
    valid=valid && Number(tests)===cases.length && cases.length>0 && Number(failures)===failed.length &&
      skipped==='0' && errors==='0' && cases.every(c=>c.classname===name && c.name && !c.invalid)
    for (const c of cases) rows.push({name:name+'.'+c.name,ok:c.failure===null,
      assertion:['java.lang.AssertionError','org.junit.ComparisonFailure'].includes(c.failure)})
  }
  const failed=rows.filter(r=>!r.ok).length
  return parsed(valid?[rows.length-failed,failed]:[],rows)
}

// A generated lambda or state enum also belongs to the selected class.
// Never include a similarly named production or test class in its digest.
export function startupFamily(files,stem) {
  assert(files.includes(stem+'.class'),'Missing compiled startup class')
  return files.filter(f=>f===stem+'.class' || (f.startsWith(stem+'$') && f.endsWith('.class'))).sort()
}

export function startupTarget(filter) {
  const match=/^dev\.domport\.bench\.(TapSequence|FrameTimeline)Test(?:\.\w+)?$/.exec(filter)
  assert(match,'Unknown startup test')
  const name=match[1]
  return {name,owner:'dev.domport.bench.'+name+'Test',
    marker:name==='TapSequence'?'DP_STARTUP_TOUCH':'DP_STARTUP_FRAME'}
}

// A stale JUnit XML, a different Gradle task failure or a cached run
// cannot prove that the instrument was compiled and the assertion ran.
export function startupEvidence(log,report,filter,exit) {
  const {name,owner,marker:tag}=startupTarget(filter)
  assert(report.complete && report.rows.length>0)
  assert(report.rows.every(r=>r.name.startsWith(owner+'.')))
  if(filter!==owner)assert.deepEqual(report.rows.map(r=>r.name),[filter])
  const marker=log.split(/\r?\n/).filter(s=>s.startsWith('DP_STARTUP_'))
  assert.equal(marker.length,1)
  const fields=/^(?:DP_STARTUP_TOUCH|DP_STARTUP_FRAME) ([0-9a-f]{64}) ([0-9a-f]{64}) ([\w.]+)$/.exec(marker[0])
  assert(fields && fields[3]===filter && marker[0].startsWith(tag+' '))
  const failures=report.rows.filter(r=>!r.ok)
  assert(failures.every(r=>r.assertion))
  assert.equal(exit,failures.length?1:0)
  const task='> Task :testReleaseUnitTest'
  const lines=log.split(/\r?\n/)
  // Gradle can print a task header while a slow test is still running.
  // Only a failing task can then print a second line with its outcome.
  const headers=lines.filter(s=>/^\s*>\s+Task\s+:testReleaseUnitTest(?:\s|$)/.test(s))
  const expanded=exit===1 && headers.length===2
  const outcome=task+(exit?' FAILED':'')
  assert.deepEqual(headers,expanded?[task,outcome]:[outcome])
  const start=lines.indexOf(headers[0]),end=lines.indexOf(outcome)
  const stamp=lines.indexOf(marker[0])
  assert(end<stamp,'Startup outcome after bytecode marker')
  const boundary=expanded?end:stamp
  assert(!lines.slice(start+1,boundary).some(s=>/^\s*>\s+Task\s/.test(s)),'Interleaved startup task')
  assert.deepEqual(lines.filter(s=>/^> Task .* FAILED$/.test(s)),exit?[task+' FAILED']:[])
  assert.deepEqual(lines.filter(s=>s.startsWith('Execution failed for task ')),
    exit?["Execution failed for task ':testReleaseUnitTest'."]:[])
  const builds=lines.filter(s=>/^BUILD /.test(s))
  assert.equal(builds.length,1)
  const summary=/^BUILD (FAILED|SUCCESSFUL) in (?:\d+ms|\d+s|\d+m(?: \d+s)?)$/.exec(builds[0])
  assert.equal(summary?.[1],exit?'FAILED':'SUCCESSFUL')
  const names=[]
  for(const [i,line] of lines.entries()) {
    const failed=/^(\w+) > (\w+) FAILED$/.exec(line)
    if(!failed)continue
    assert(i>start && i+1<boundary,'Assertion outside startup task')
    assert.equal(failed[1],name+'Test')
    const trace=/^ +java\.lang\.AssertionError at (\w+)\.kt:[1-9]\d*$/.exec(lines[i+1])
    assert.equal(trace?.[1],name+'Test')
    names.push(owner+'.'+failed[2])
  }
  const traces=lines.filter(line=>/^\s+java\.lang\.AssertionError at /.test(line))
  assert.equal(traces.length,failures.length,'Unpaired startup assertion')
  assert.deepEqual(names.sort(),failures.map(r=>r.name).sort())
  return {code:fields[1],test:fields[2],filter}
}

export function startupBuilds(before,mutant,after) {
  assert.deepEqual(before,after,'Restored startup bytecode changed')
  assert.equal(before.test,mutant.test,'Startup test bytecode changed')
  assert.equal(before.filter,mutant.filter,'Startup test selection changed')
  assert.notEqual(before.code,mutant.code,'Startup bytecode did not change')
}

function parsed(counts,rows) {
  const passed = rows.filter(r=>r.ok).length
  const complete = rows.length>0 && new Set(rows.map(r=>r.name)).size===rows.length &&
    Number(counts[0])===passed && Number(counts[1])===rows.length-passed &&
    counts.slice(2).every(value=>value==='0')
  return {complete,rows}
}

function inventory(report) { return report.rows.map(r=>r.name).sort() }
export function verdict(before,mutant,after,target,expect='assertion') {
  if (!['assertion','missing-throws','missing-rejection'].includes(expect))
    return {status:'INVALID',reason:'unknown expected failure'}
  const controls = [before,after]
  const valid = report=>report.complete && !report.signal && !report.error
  const same = report=>JSON.stringify(inventory(report))===JSON.stringify(inventory(before))
  if (!controls.every(report=>valid(report) && report.exit===0 && report.rows.every(r=>r.ok) && same(report)))
    return {status:'INVALID',reason:'clean controls failed or differed'}
  const candidates = before.rows.filter(r=>r.name.includes(target))
  if (candidates.length!==1) return {status:'INVALID',reason:'target test missing or ambiguous'}
  if (!valid(mutant) || !same(mutant)) return {status:'INVALID',reason:'incomplete mutant run or changed tests'}
  const failed = mutant.rows.filter(r=>!r.ok)
  if (mutant.exit===0 && !failed.length) return {status:'SURVIVED',failed:[]}
  // A rejection check is only broken if it returned without throwing.
  // A mismatched exception or an unrelated sibling crash is inconclusive.
  const expectedFailure=expect==='missing-throws'
    ? failed.some(r=>r.name===target && r.missingThrows===true)
    : failed.some(r=>r.name===target && r.missingRejection===true)
  if (expect!=='assertion' && (failed.some(r=>!r.assertion) || !expectedFailure))
    return {status:'INVALID',reason:'expected a direct missing rejection',failed:failed.map(r=>r.name)}
  const kills = failed.filter(r=>r.name.includes(target) && r.assertion).map(r=>r.name)
  if (![1,65,101].includes(mutant.testFailure) || mutant.exit!==mutant.testFailure || !kills.length)
    return {status:'INVALID',reason:'no matching assertion failure',failed:failed.map(r=>r.name)}
  return {status:'KILLED',kills,failed:failed.map(r=>r.name)}
}

// This shortlist only prioritizes local regression checks. The mandatory
// conformance, platform and release suites always run in full.
export function select(results) {
  const pending = new Map(results.filter(r=>r.status==='KILLED').map(r=>[r.id,r]))
  const selected = []
  while (pending.size) {
    const coverage = new Map()
    for (const {id,suite,kills} of pending.values()) for (const test of kills) {
      const key = suite+' / '+test
      if (!coverage.has(key)) coverage.set(key,[])
      coverage.get(key).push(id)
    }
    const [test,detected] = [...coverage].sort(([a,x],[b,y])=>y.length-x.length || a.localeCompare(b))[0]
    assert(detected.length)
    selected.push({test,detected})
    for (const id of detected) pending.delete(id)
  }
  return selected
}
