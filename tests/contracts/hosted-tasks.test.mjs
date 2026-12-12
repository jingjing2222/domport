import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tasks } from '../../scripts/ci/lanes.mjs'
import { integrationEntry, verifyDevelopment } from '../../scripts/ci/hosted-tasks.mjs'

const hosted={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'}
const summary={mode:'integration',stage:'integration',platform:'ios',sha:'f'.repeat(40)}
test('hosted development tasks cannot replace full, direct or physical execution',()=>{
  for (const task of tasks) {
    const scoped=['W06','S06','S07','S08','O06'].includes(task.id)
    const selected=integrationEntry(task,summary,hosted)
    assert.equal(selected.smoke,scoped)
    if(scoped)assert(selected.entry.endsWith('/hosted.mjs'))
    for(const stage of ['w13','candidate','main']){
      assert.deepEqual(integrationEntry(task,{...summary,stage},hosted),{entry:task.entry,smoke:false})
    }
    for(const mode of ['fast','task','mobile','full','services']){
      assert.deepEqual(integrationEntry(task,{...summary,mode},hosted),{entry:task.entry,smoke:false})
    }
    for(const env of [{},{...hosted,GITHUB_ACTIONS:'false'},{...hosted,RUNNER_ENVIRONMENT:'custom'}]){
      assert.deepEqual(integrationEntry(task,summary,env),{entry:task.entry,smoke:false})
    }
  }
})
test('each hosted result identifies its limited scope, platform, stage and exact SHA',()=>{
  const result={...summary,smoke:true,acceptance:false}
  verifyDevelopment(result,summary)
  for(const altered of [{smoke:false},{acceptance:true},{acceptance:undefined},{platform:'android'},
    {sha:'e'.repeat(40)},{stage:'candidate'}]){
    assert.throws(()=>verifyDevelopment({...result,...altered},summary))
  }
})
