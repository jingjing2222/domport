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
    return {name,ok:result==='ok',assertion:/^\s*code: ['"]?ERR_ASSERTION\b/m.test(detail),detail}
  })
  const count = field=>{
    const matches = [...log.matchAll(new RegExp('^# '+field+' (\\d+)$','gm'))]
    return matches.length===1 ? matches[0][1] : undefined
  }
  const counts = ['pass','fail','skipped','cancelled','todo'].map(count)
  return parsed(Number(count('tests'))===rows.length ? counts : [],rows)
}

function parsed(counts,rows) {
  const passed = rows.filter(r=>r.ok).length
  const complete = rows.length>0 && new Set(rows.map(r=>r.name)).size===rows.length &&
    Number(counts[0])===passed && Number(counts[1])===rows.length-passed &&
    counts.slice(2).every(value=>value==='0')
  return {complete,rows}
}

function inventory(report) { return report.rows.map(r=>r.name).sort() }
export function verdict(before,mutant,after,target) {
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
  const kills = failed.filter(r=>r.name.includes(target) && r.assertion).map(r=>r.name)
  if (![1,101].includes(mutant.testFailure) || mutant.exit!==mutant.testFailure || !kills.length)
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
