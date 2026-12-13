import assert from 'node:assert/strict'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { matrix } from '../../harness/evidence.mjs'
import { labels } from './verify.mjs'

const number = value => Number.isFinite(value) ? value : null
const rect = view => view ? {
  attached:view.attached===true, visible:view.visible===true,
  x:number(view.x), y:number(view.y), w:number(view.w), h:number(view.h)
} : null

// Commit diagnostic samples as the host responds. A later login, verification
// or replay failure must not discard the native evidence from the first load.
// Project a fixed set of numeric/boolean fields. Never serialize a native
// response, network value, DOM string, command payload or exception here.
export function journal({out,sha},site,device,scripting) {
  assert(matrix.wordpressCases.includes(site.key))
  assert(['ios','android'].includes(device.platform) && ['native','rn'].includes(device.kind))
  assert.match(sha,/^[a-f0-9]{40}$/)
  const folder = join(out,'diagnostics',site.key,device.platform+'-'+device.kind)
  mkdirSync(folder,{recursive:true,mode:0o700})
  const path = join(folder,scripting?'scripts.jsonl':'document.jsonl')
  const write = (row,flag='a') => writeFileSync(path,JSON.stringify(row)+'\n',{flag,mode:0o600})
  write({event:'started',sha,scripting},'wx')
  let phase = 'start'
  return {
    visit(mode) {
      assert(['live','replay'].includes(mode))
      phase = mode
      write({event:'opening',mode})
      return (label,{width,height,page,eventCount,events})=>{
        assert(label==='inspect' || labels[Number(scripting)].includes(label))
        const nodes = page?.nodes
        write({event:label,mode,ns:process.hrtime.bigint().toString(),
          generation:number(page?.generation),revision:number(page?.revision),
          events:number(eventCount ?? events?.length),width:number(width),height:number(height),
          complete:page?.complete===true,views:number(page?.viewCount),
          ridge:rect(nodes?.['#recent-walks a']?.native),steps:rect(nodes?.['#take-step']?.native)})
      }
    },
    verify() { phase='verification'; write({event:'verifying'}) },
    finish(passed) { write({event:passed?'verified':'failed',phase}) }
  }
}
