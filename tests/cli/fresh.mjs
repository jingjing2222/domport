import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digest, root, text } from '../../examples/rn/native.mjs'

// Populate an empty directory from the immutable tree through an alternate
// index. No branch or linked worktree is created and local edits stay out.
export function fresh(sha) {
  const work = mkdtempSync(join(tmpdir(), 'domport-codegen-'))
  const checkout = join(work, 'checkout')
  mkdirSync(checkout)
  const env = { ...process.env, GIT_INDEX_FILE:join(work, 'index'),
    GIT_DIR:text('git', 'rev-parse', '--absolute-git-dir'), GIT_WORK_TREE:checkout }
  const git = (...args) => execFileSync('git', args, { cwd:checkout, env, encoding:'utf8' })
  const invoke = (...args) => execFileSync('pnpm', args, {
    cwd:checkout, timeout:300000, encoding:'utf8', maxBuffer:8 << 20
  })
  const cli = (...args) => invoke('--dir', 'examples/rn', 'exec', 'domport', ...args)
  try {
    assert.equal(sha, text('git', 'rev-parse', 'HEAD'))
    git('read-tree', sha)
    git('checkout-index', '--all')
    invoke('install', '--frozen-lockfile')
    const generated = git('ls-files', 'generated/extensions', 'generated/webidl',
      'packages/android/probe.*', 'packages/ios/probe.*', 'packages/haptics/index.*').trim().split('\n')
    assert.ok(generated.length >= 14)
    for (const file of generated) rmSync(join(checkout, file))
    cli('codegen', '--kind', 'all')
    cli('codegen', '--kind', 'all', '--check')
    invoke('exec', 'tsc', '-p', 'tests/cli')
    const assets = join(work, 'assets')
    cli('build', '--output', assets)
    const bytes = name => readFileSync(join(assets, name, 'standard/app.js'))
    assert.ok(bytes('ios').equals(bytes('android')))
    assert.ok(bytes('ios').equals(readFileSync(join(root, 'contracts/fixtures/render.js'))))
    cli('compatibility', '--manifest', join(assets, 'ios/extensions/domport.requires.json'))
    assert.equal(git('diff', '--exit-code', sha, '--'), '')
    assert.equal(git('ls-files', '--others', '--exclude-standard'), '')
    return { sha, generated, diff:'clean', bundleSha256:digest(bytes('ios')),
      lockSha256:digest(readFileSync(join(checkout, 'pnpm-lock.yaml'))) }
  } finally {
    rmSync(work, { recursive:true, force:true })
  }
}
