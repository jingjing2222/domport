import assert from 'node:assert/strict'
import { tasks } from '../../../scripts/ci/lanes.mjs'
import { fullStages, matrix } from '../../harness/evidence.mjs'
import { git } from '../../harness/log.mjs'

export const mobileSuites = ['S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08']
export const hardware = ['interaction', 'counters', 'O06', 'scenes']
export const setup = ['toolchain', 'rust', 'workspace', 'generation', 'environment', 'mobile-link', 'sdk-build', 'arm64']

// The website entry runs all seven constituent suites in one execution
// tree. The startup driver owns O06. Do not spend a second run on either.
export function direct(platform) {
  assert(matrix.platforms.includes(platform))
  return tasks.filter(t => ['shared', 'both', platform].includes(t.scope) &&
    !mobileSuites.includes(t.id) && t.id !== 'O06')
}

export function steps(platform) {
  const ordered = [...setup, ...direct(platform).map(t => t.id), 'remote', 'wpt', 'test262', ...hardware]
  assert.equal(new Set(ordered).size, ordered.length)
  const coverage = tasks.filter(t => t.scope !== 'full' && ['both', 'shared', platform].includes(t.scope))
  for (const { id } of coverage) assert(ordered.includes(id) || mobileSuites.includes(id), 'Omitted ' + id)
  return ordered
}

export function checkout({ sha, stage, platform, head, base }, clean = true) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert(fullStages.includes(stage))
  assert(matrix.platforms.includes(platform))
  assert.equal(git('rev-parse', 'HEAD'), sha)
  assert.equal(git('status', '--porcelain', ...(clean ? [] : ['--untracked-files=no'])), '', 'Dirty checkout')
  if (stage === 'candidate') {
    for (const parent of [head, base]) {
      assert.match(parent, /^[a-f0-9]{40}$/)
      git('merge-base', '--is-ancestor', parent, sha)
    }
  } else assert(head === undefined && base === undefined)
  return git('rev-parse', 'HEAD^{tree}')
}
