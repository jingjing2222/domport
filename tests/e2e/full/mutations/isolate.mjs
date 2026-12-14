import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// A long isolated sweep can create enough Git objects to change the
// default hash abbreviation between otherwise identical runs.
export function sourcePatch(project,path) {
  return execFileSync('git',['diff','--full-index','--no-ext-diff','--no-textconv','--no-color','--',path],
    {cwd:project,encoding:'utf8',timeout:180000,maxBuffer:16<<20})
}

const literal=name=>name.replace(/[.*+?^$()|[\]\\]/g,'\\$&')

// Detect stale or overlapping replacements before spending a full build
// cycle on controls. Recheck each file just before editing the clone.
export function assertSource(source,{id,from,to}) {
  assert(typeof from==='string' && from && typeof to==='string' && from!==to,'Empty or unchanged mutation '+id)
  const offset=source.indexOf(from)
  assert(offset>=0,'Missing source for '+id)
  assert.equal(source.lastIndexOf(from),offset,'Non-unique source for '+id)
  // Git checks whole changed lines, including the parts on either side
  // of the replacement. Leave existing whitespace on unrelated lines alone.
  const start=offset===0?0:source.lastIndexOf('\n',offset-1)+1
  const rest=offset+from.length
  const end=source.indexOf('\n',rest)
  const lines=source.slice(start,offset)+to+source.slice(rest,end===-1?source.length:end)
  assert(!/[ \t]+\r?$/m.test(lines),'Trailing whitespace in mutation '+id)
}

// Staged Rust probes have both standalone tests and cfg-gated modules.
// A missing boundary must fail closed even if the target text is present.
export function beforeRustControls(source,from) {
  const boundary=source.search(/#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|test)\s*\]/)
  const start=source.indexOf(from)
  return boundary>0 && start>=0 && start+from.length<=boundary
}

// A patch rejected before the private commit can leave an unstaged
// edit even though HEAD is unchanged. Restore just the affected file.
export function restoreSource(git,base,path) {
  if (git('rev-parse','HEAD')===base) {
    git('restore','--source='+base,'--staged','--worktree','--',path)
  }
  git('checkout','--quiet','--detach',base)
}

// Use the runner's own selection mechanism. Keep the test file, build
// target, test runner, reporter and flags identical to the discovery run.
export function only(suite,name) {
  const args=suite.command.slice()
  assert(name && !/[\r\n\0]/.test(name))
  if (suite.group==='node') {
    assert.equal(args.at(-2),'--test-reporter=tap')
    args.splice(-1,0,'--test-name-pattern=^'+literal(name)+'$')
  } else if (suite.group==='rust') {
    const end=args.indexOf('--')
    const target=args.includes('--lib') ? args.indexOf('--lib')+1 : args.indexOf('--test')+2
    assert(target>1 && end>=target && end-target<=1 && /^[\w:]+$/.test(name))
    if (end>target) assert(name.includes(args[target]))
    args.splice(target,end-target,name)
    args.push('--exact')
  } else if (suite.uikit) {
    assert(/^\w+\(\)$/.test(name))
    args.push(name)
  } else if (suite.format==='swift') {
    assert.equal(args.at(-2),'--filter')
    assert(/^\w+\(\)$/.test(name))
    // Swift Testing may include a source location after the function ID.
    // Match both parentheses and verify the sole reported method separately.
    args[args.length-1]='(^|[./])'+literal(name.slice(0,-2))+'[(][)]'
  } else {
    assert.equal(suite.format,'junit')
    const owner=name.slice(0,name.lastIndexOf('.'))
    assert(suite.classes.includes(owner) && /^[\w.]+$/.test(name))
    const i=args.indexOf('--tests')
    assert(i>0)
    args.splice(i+1,Infinity,name)
    return {...suite,classes:[owner],command:args}
  }
  return {...suite,command:args}
}

export function batches(key,suite,mutants,discovery) {
  if (!discovery) return [{suite,label:key,mutants}]
  assert(discovery.complete && discovery.exit===0 && !discovery.signal && !discovery.error &&
    discovery.rows.every(row=>row.ok),'Failed test discovery in '+key)
  const groups=new Map()
  for (const item of mutants) {
    const matches=discovery.rows.filter(row=>row.name.includes(item.test))
    assert.equal(matches.length,1,'Expected one test for '+item.id)
    const name=matches[0].name
    if (!groups.has(name)) groups.set(name,{
      suite:only(suite,name),name,label:key+'-only-'+groups.size,mutants:[]})
    groups.get(name).mutants.push(item)
  }
  return [...groups.values()]
}

// A permissive runner filter, duplicated name or unreported skip cannot
// turn a multi-test run into an independently confirmed selection.
export function checkOnly(report,name) {
  if (name) assert.deepEqual(report.rows.map(row=>row.name),[name])
}
