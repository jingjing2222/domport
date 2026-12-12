import { appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { withBuild } from './stage.mjs'

const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
await withBuild(sha,async ({project}) => {
  appendFileSync(join(project,'crates/domport-runtime/Cargo.toml'),`
[[test]]
name = "remote-controls"
path = "../../tests/e2e/remote/controls.rs"
`)
  const common = ['test','--locked','-p','domport-runtime','--features','remote-observation']
  execFileSync('cargo',[...common,'--lib','remote_failure_labels_never_include_untrusted_text'],
    {cwd:project,stdio:'inherit',timeout:600000})
  execFileSync('cargo',[...common,'--test','remote-controls'],
    {cwd:project,stdio:'inherit',timeout:600000})
})
