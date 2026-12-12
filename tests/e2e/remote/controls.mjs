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
  execFileSync('cargo',['test','--locked','-p','domport-runtime','--test','remote-controls'],
    {cwd:project,stdio:'inherit',timeout:600000})
})
