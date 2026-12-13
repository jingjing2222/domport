import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'

// Official prebuilt RN/Hermes releases for the production Metro bundle.
// Verify every cached artifact before extraction, including CI-provided caches.
const dependencies = [
  ['react/react-native-artifacts/0.89.0/react-native-artifacts-0.89.0-reactnative-core-release.tar.gz',
    '38d2204da33bb06e0cfafce3e053d31c511c1d71da939e29990dee8118cbeed1'],
  ['react/react-native-artifacts/0.89.0/react-native-artifacts-0.89.0-reactnative-dependencies-release.tar.gz',
    '4cb7760c25b668d28d49db87c256e974e6f730d2b310ee3ab1a7f6dff7f1c453'],
  ['hermes/hermes-ios/260318099.0.9/hermes-ios-260318099.0.9-hermes-ios-release.tar.gz',
    '41d2afb0a90a6c2acdf70951323ff95251bfdbfdee2165b5bd907dad2e9b2219']
]

export function extractFrameworks(work) {
  const cache = process.env.DOMPORT_RN_CACHE ?? join(work, 'downloads')
  const frameworks = join(work, 'frameworks')
  mkdirSync(cache, { recursive: true })
  mkdirSync(frameworks)
  const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
  for (const [path, expected] of dependencies) {
    const file = join(cache, basename(path))
    if (!existsSync(file)) {
      const temp = file + '.' + randomUUID()
      try {
        execFileSync('curl', ['--proto', '=https', '--proto-redir', '=https', '--retry', '2',
          '-fLsS', '--max-time', '240', '-o', temp, 'https://repo.reactnative.dev/maven2/com/facebook/' + path])
        assert.equal(digest(temp), expected, 'Unexpected RN artifact')
        renameSync(temp, file)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    assert.equal(digest(file), expected, 'Unexpected cached RN artifact')
    execFileSync('tar', ['-xzf', file, '-C', frameworks, '--include', '*/ios-arm64_x86_64-simulator/*'])
  }
  return { frameworks, dependencies }
}
