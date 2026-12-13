import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkAccessibilityTrace } from './verify.mjs'
import { withSimulator } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'base', 'head'].map(name => [name, { type: 'string' }])) })
const { out, sha, stage, platform } = values
const source = 'tests/accessibility/assets/fixture.js'
const sourceBytes = readFileSync(source)
const digest = createHash('sha256').update(sourceBytes).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked source')
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'main', 'candidate'].includes(stage))

// The two true-host lanes also exercise invalid/stale input and canceled
// actions on the shared VM. A filtered suite with no tests is a failure.
const host = execFileSync('cargo', ['test', '--locked', '-p', 'domport-core', '-p', 'domport-runtime',
  '-p', 'domport-ffi', '--lib', 'accessibility::'], { encoding: 'utf8', timeout: 900000 })
for (const test of ['logical_order_and_actions_survive_view_flattening',
  'explicit_labels_descriptions_dynamic_checks_and_secure_redaction',
  'fieldset_first_legend_preserves_only_eligible_accessibility_actions',
  'native_checkedness_and_role_specific_mixed_states_do_not_conflict',
  'aria_disabled_override_does_not_enable_a_disabled_html_control',
  'indeterminate_checkbox_crosses_the_dom_and_wire_and_restores_after_cancellation',
  'indeterminate_selector_updates_without_fabricating_a_content_attribute',
  'only_current_leased_semantics_accept_actions',
  'assistive_dispatch_uses_logical_targets_focus_adjustments_and_cancelable_defaults']) {
  assert(host.includes(test + ' ... ok'), test)
}

function verify(trace) {
  writeFileSync(join(out, 'host.log'), host)
  writeFileSync(join(out, 'fixture.js'), sourceBytes)
  return checkAccessibilityTrace(trace, { sha, digest, platform })
}

if (platform === 'ios') {
  withSimulator('W09', ({ project, sim, test }) => {
    for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) {
      copyFileSync(join('tests/accessibility/ios', file), join(project, 'platforms/ios/RuntimeTests/App', file))
    }
    copyFileSync(source, join(project, 'contracts/fixtures/render.js'))
    const application = 'dev.domport.playground'
    try {
      const { names, device } = test('accessibility', ['testAssistiveTraversal'], 'RuntimeUITests/testAssistiveTraversal')
      const app = sim('get_app_container', application, 'app')
      assert(sourceBytes.equals(readFileSync(join(app, 'render.js'))))
      const trace = join(sim('get_app_container', application, 'data'), 'Documents/accessibility.json')
      copyFileSync(trace, join(out, 'accessibility.json'))
      const path = join(out, 'accessibility-attachments')
      const files = JSON.parse(readFileSync(join(path, 'manifest.json'))).flatMap(row => row.attachments)
      assert(files.filter(file => file.exportedFileName.endsWith('.png')).length >= 4)
      const trees = files.filter(file => file.exportedFileName.endsWith('.txt'))
      assert(trees.length >= 4)
      for (const row of trees) {
        assert(!/WKWebView|UIWebView/.test(readFileSync(join(path, row.exportedFileName), 'utf8')))
      }
      return { names, device, ...verify(JSON.parse(readFileSync(trace))) }
    } catch (error) {
      try {
        const trace = join(sim('get_app_container', application, 'data'), 'Documents/accessibility.json')
        if (existsSync(trace)) copyFileSync(trace, join(out, 'accessibility.json'))
        sim('io', 'screenshot', join(out, 'failure.png'))
      } catch {}
      throw error
    }
  })
} else {
  const { runAndroid } = await import('./android/run.mjs')
  await runAndroid({ out, sha, stage, platform, source, verify })
}
