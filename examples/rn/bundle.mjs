import assert from 'node:assert/strict'
import { mkdirSync, renameSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')
const metro = require('metro')
const root = dirname(fileURLToPath(import.meta.url))
const [platform, output] = process.argv.slice(2)
assert.ok(['ios','android'].includes(platform) && isAbsolute(output))
const config = mergeConfig(getDefaultConfig(root), {
  projectRoot: root, watchFolders: [join(root, '../..')], maxWorkers: 2,
  resolver: { nodeModulesPaths: [join(root, 'node_modules'), join(root,'../../node_modules')],
    useWatchman: false }
})
mkdirSync(dirname(output), { recursive: true })
await metro.runBuild(config, { platform, entry: join(root,'index.js'), dev: false, minify: true, out: output + '.js' })
renameSync(output + '.js', output)
