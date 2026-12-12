import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { wptSupport } from './wpt/support.mjs'

export const pins=JSON.parse(readFileSync(new URL('../../contracts/matrix/standards.json',import.meta.url)))
const supporting = {
  test262:['harness/', 'test/language/expressions/dynamic-import/', 'test/language/module-code/'],
  wpt:[...wptSupport,'resources/testharness.js','resources/testharnessreport.js','resources/testdriver.js',
    'resources/testdriver-vendor.js','common/utils.js','dom/nodes/MutationObserver-helper.js',
    'dom/nodes/Node-constants.js','dom/nodes/Document-createElement-namespace.js',
    'html/semantics/scripting-1/the-script-element/execution-timing/',
    'html/semantics/scripting-1/the-script-element/microtasks/']
}
const sha = data=>createHash('sha256').update(data).digest('hex')
export function sources(name,parent,offline=false) {
  assert(['wpt','test262'].includes(name) && isAbsolute(parent))
  const pin=pins[name]
  const dir=join(parent,name+'-'+pin.commit)
  mkdirSync(dir,{recursive:true})
  const git=(...args)=>execFileSync('git',['-c','core.quotePath=false',...args],
    {cwd:dir,encoding:'utf8',maxBuffer:64<<20,timeout:300000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}})
  const required=[...pin.mandatory,...supporting[name]]
  if (!existsSync(join(dir,'.git'))) {
    assert(!offline,'Missing offline '+name+' source')
    git('init','--quiet')
    git('remote','add','origin',pin.repository)
    git('config','remote.origin.promisor','true')
    git('config','remote.origin.partialclonefilter','blob:none')
  }
  assert.equal(git('remote','get-url','origin').trim(),pin.repository)
  if (!offline) {
    let available=false
    try {available=git('rev-parse','--verify','--quiet',pin.commit+'^{commit}').trim()===pin.commit}
    catch { /* first fetch */ }
    if (!available) git('fetch','--quiet','--no-tags','--depth=1','--filter=blob:none','origin',pin.commit)
  }
  assert.equal(git('rev-parse',pin.commit+'^{tree}').trim(),pin.tree)
  const names=git('ls-tree','-r','--name-only',pin.commit)
  assert.equal(sha(names),pin.inventorySHA256)
  const inventory=new Set(names.trimEnd().split('\n'))
  assert.equal(inventory.size,pin.inventoryPaths)
  assert.equal(new Set(pin.mandatory).size,pin.mandatoryFiles)
  for (const source of pin.mandatory) assert(inventory.has(source),'Missing '+source)
  if (!offline) {
    git('sparse-checkout','set','--no-cone',...required.map(p=>'/'+p))
    git('checkout','--quiet','--detach',pin.commit)
  }
  assert.equal(git('rev-parse','HEAD').trim(),pin.commit)
  assert.equal(git('status','--porcelain').trim(),'','Modified standards inputs')
  const files=Object.fromEntries(pin.mandatory.map(path=>[path,sha(readFileSync(join(dir,path)))]))
  return {dir,inventory,files,commit:pin.commit,tree:pin.tree}
}
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  for(const suite of ['wpt','test262']){
    const result=sources(suite,process.argv[2],process.argv.includes('--offline'))
    console.log(suite,result.commit,result.inventory.size,Object.keys(result.files).length)
  }
}
