import assert from 'node:assert/strict'
import { copyFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { digest } from '../harness/evidence.mjs'
import { withSimulator, xc } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'head', 'base'].map(k => [k, { type: 'string' }])) })
const source = 'tests/layout/assets/layout.html'
const fixture = digest(readFileSync(source))

if (values.platform === 'ios') {
  withSimulator('W04', ({ project, out, test, sim }) => {
    const { names, device } = test('sdk', ['layoutFieldsRequireNegotiationAndValidateEveryComponent',
      'hostLoadsHTMLAndDoesNotGrantAppPrivileges'])
    // Replace only the entry points in the harness's private copy. The SDK
    // and XCFramework are the same ones linked in the shipping playground.
    const app = join(project, 'platforms/ios/RuntimeTests/App')
    copyFileSync('tests/layout/ios/LayoutController.swift', join(app, 'RuntimePlayground.swift'))
    copyFileSync('tests/layout/ios/LayoutUITests.swift', join(app, 'RuntimeUITests.swift'))
    copyFileSync(source, join(app, 'variant.js'))
    const name = 'testNativeLayoutAfterTapAndRotation'
    test('layout', [name], 'LayoutUITests/' + name)
    const bundle = sim('get_app_container', 'dev.domport.playground', 'app')
    assert.equal(digest(readFileSync(join(bundle, 'variant.js'))), fixture)
    const binary = join(bundle, 'DomportPlayground.debug.dylib')
    const symbols = xc('nm', '-gj', binary).split('\n')
    for (const symbol of ['dp_enable_layout', 'dp_enable_clipping', 'dp_image_bytes', 'dp_resize', 'dp_click']) {
      assert(symbols.includes('_' + symbol), 'Missing linked symbol ' + symbol)
    }
    copyFileSync(source, join(out, 'layout.html'))
    return { device, fixture, binary: digest(readFileSync(binary)), sdkTests: names, uiTest: name }
  })
} else {
  assert.equal(values.platform, 'android')
  const { android } = await import('./android/run.mjs')
  await android(values, source, fixture)
}
