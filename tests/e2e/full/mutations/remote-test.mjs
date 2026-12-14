// The runtime observation code exists only in the staged E2E workspace.
// Keep the normal libtest selection, report and exit code for mutation review.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { withBuild } from '../../remote/stage.mjs'

const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const args = process.argv.slice(2)
assert(args[0]==='--lib' || (args[0]==='--test' && args[1]==='remote-controls'))
await withBuild(sha,async ({project})=>{
  appendFileSync(join(project,'crates/domport-runtime/Cargo.toml'),`
[[test]]
name = "remote-controls"
path = "../../tests/e2e/remote/controls.rs"
`)
  const run=spawnSync('cargo',['test','--offline','--locked','-p','domport-runtime',
    '--features','remote-observation',...args],{cwd:project,stdio:'inherit',timeout:600000})
  if(run.error) throw run.error
  assert.equal(run.signal,null)
  process.exitCode=run.status
})
