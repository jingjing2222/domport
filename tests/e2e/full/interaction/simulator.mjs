// Runs in a separate process so the shared simulator runner owns the
// temporary simulator, Xcode project and result bundle for its entire life.
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withSimulator } from '../../../../platforms/ios/RuntimeTests/simulator.mjs'
import { folder, sha256 } from './assets.mjs'
import { iosController } from './build.mjs'

const encoded = readFileSync(0)
const plan = JSON.parse(encoded)
assert(['simulator-auto', 'simulator-keyboard'].includes(plan.mode))
assert.match(plan.nonce, /^[a-f0-9]{32}$/)
assert.equal(plan.appId, 'dev.domport.interaction.r' + plan.nonce)
assert.equal(plan.digest, sha256(JSON.stringify(plan.scripts)))

withSimulator('interaction', ({ out, sha, stage, platform, sim, project, test }) => {
  assert.equal(platform, 'ios')
  assert.equal(stage, 'w13')
  assert.equal(plan.sha, sha)
  const target = join(project, 'platforms/ios/RuntimeTests/App')
  const pbx = join(project, 'examples/ios/DomportPlayground.xcodeproj/project.pbxproj')
  const source = readFileSync(pbx, 'utf8')
  const prefix = 'PRODUCT_BUNDLE_IDENTIFIER = dev.domport.playground'
  assert.equal(source.split(prefix).length, 5)
  writeFileSync(pbx, source.replaceAll(prefix, 'PRODUCT_BUNDLE_IDENTIFIER = ' + plan.appId))
  writeFileSync(join(target, 'RuntimePlayground.swift'), iosController())
  copyFileSync(join(folder, 'ios/RuntimeUITests.swift'), join(target, 'RuntimeUITests.swift'))
  writeFileSync(join(project, 'contracts/fixtures/render.js'), encoded)
  const keyboard = plan.mode === 'simulator-keyboard'
  if (keyboard) {
    // Only configure the newly created disposable simulator. The test must
    // find the Hangul keys and the app must report an active Korean input mode.
    const layout = 'ko_KR@sw=Korean;hw=Automatic'
    const read = () => sim('spawn', 'defaults', 'read', 'NSGlobalDomain', 'AppleKeyboards')
    if (!read().split('"')[1]?.startsWith('ko_KR@sw=Korean;')) {
      sim('spawn', 'defaults', 'write', 'NSGlobalDomain', 'AppleKeyboards', '-array', layout, 'en_US@sw=QWERTY;hw=Automatic')
      sim('shutdown')
      sim('bootstatus', '-b')
    }
    assert(read().split('"')[1]?.startsWith('ko_KR@sw=Korean;'), 'Korean two-set keyboard is unavailable')
  }
  const name = keyboard ? 'testSimulatorKeyboard' : 'testSimulatorInteraction'
  let suite
  try {
    suite = test('interaction', [name], 'RuntimeUITests/' + name)
  } finally {
    // Preserve the failed or partial app output as well as the Xcode log.
    try {
      const data = sim('get_app_container', plan.appId, 'data')
      const path = join(data, 'Documents/interaction.json')
      if (existsSync(path)) copyFileSync(path, join(out, 'interaction.json'))
    } catch (error) {
      if (suite) throw error
    }
  }
  const app = sim('get_app_container', plan.appId, 'app')
  assert(readFileSync(join(app, 'render.js')).equals(encoded))
  const binary = sha256(Buffer.concat(['DomportPlayground', 'DomportPlayground.debug.dylib']
    .map(name => readFileSync(join(app, name)))))
  const trace = sha256(readFileSync(join(out, 'interaction.json')))
  return { binary, trace, nonce:plan.nonce, digest:plan.digest, suite }
})
