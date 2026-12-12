import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync, writeFileSync} from 'node:fs'
import {join,posix} from 'node:path'
import {fileURLToPath} from 'node:url'
import {pins,sources} from './sources.mjs'

const digest=b=>createHash('sha256').update(b).digest('hex')
function metadata(text) {
  // The pinned mandatory set uses flow lists and two scalar negative fields.
  // Reject other forms, unknown flags and missing metadata before execution.
  const block=text.match(/\/\*---\r?\n([\s\S]*?)\r?\n---\*\//)?.[1]
  assert(block,'Missing Test262 metadata')
  const list=key=>{
    const value=block.match(new RegExp('^'+key+':(.*)$','m'))?.[1]
    if(value===undefined)return []
    assert(/^\s*\[[^\]]*\]\s*$/.test(value),'Unsupported metadata for '+key)
    return value.trim().slice(1,-1).split(',').map(v=>v.trim()).filter(Boolean)
  }
  const flags=list('flags')
  const includes=list('includes')
  for(const flag of flags)assert(['async','module','onlyStrict','noStrict'].includes(flag),'Unknown flag '+flag)
  const negative=/^negative:/m.test(block)?{
    phase:block.match(/^  phase: (\S+)$/m)?.[1],
    type:block.match(/^  type: (\S+)$/m)?.[1]
  }:null
  if(negative){
    assert(flags.includes('module') && ['parse','runtime'].includes(negative.phase))
    assert(/^[A-Za-z0-9]+Error$/.test(negative.type))
  }
  const variants=flags.includes('module')?['module']:
    ['sloppy','strict'].filter(k=>!flags.includes(k==='strict'?'noStrict':'onlyStrict'))
  assert(variants.length)
  return {includes,variants,negative,async:flags.includes('async')}
}

export function pack262(root,offline=false){
  const {dir,files,inventory,commit,tree}=sources('test262',root,offline)
  const texts=Object.create(null)
  const read=name=>{
    assert(inventory.has(name),'Not in pinned tree '+name)
    return texts[name]??=readFileSync(join(dir,name),'utf8')
  }
  function modules(name,found=new Set()){
    for(const [,spec] of read(name).matchAll(/['"\x60](\.\.?\/[^'"\x60 \r\n]+\.js)['"\x60]/g)){
      const path=posix.normalize(posix.join(posix.dirname(name),spec))
      assert(path.startsWith('test/'))
      if(found.has(path))continue
      found.add(path)
      modules(path,found)
    }
    return [...found].sort()
  }
  const cases=[]
  for(const path of pins.test262.mandatory){
    const source=read(path)
    assert.equal(digest(source),files[path])
    const meta=metadata(source)
    const imports=modules(path)
    const harness=['assert.js','sta.js',...(meta.async?['doneprintHandle.js']:[]),...meta.includes].map(k=>'harness/'+k)
    for(const file of harness)read(file)
    for(const variant of meta.variants){
      cases.push({path,variant,harness,imports,async:meta.async,negative:meta.negative})
    }
  }
  assert.equal(cases.length,pins.test262.mandatoryVariants)
  assert.equal(new Set(cases.map(x=>x.path+'#'+x.variant)).size,cases.length)
  const hashes=Object.fromEntries(Object.entries(texts).map(([k,v])=>[k,digest(v)]))
  return {suite:'test262',commit,tree,texts,hashes,cases}
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const data=pack262(process.argv[2],process.argv.includes('--offline'))
  const bytes=JSON.stringify(data)
  writeFileSync(process.argv[3],bytes,{flag:'wx'})
  console.log(data.suite,data.commit,data.cases.length,digest(bytes))
}
