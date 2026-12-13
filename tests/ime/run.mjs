import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkEditorTrace } from './verify.mjs'
import { withSimulator } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'base', 'head'].map(name => [name, { type: 'string' }])) })
const { out, sha, stage, platform } = values
const source = 'tests/ime/assets/fixture.js'
const sourceBytes = readFileSync(source)
const digest = createHash('sha256').update(sourceBytes).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked source')
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'main', 'candidate'].includes(stage))

// The two true-host lanes also exercise invalid/stale input and canceled
// edits on the shared VM. A filtered suite with no tests is a failure.
const host = execFileSync('cargo', ['test', '--locked', '-p', 'domport-core', '-p', 'domport-runtime',
  '-p', 'domport-ffi', '--lib', 'forms::'], { encoding: 'utf8', timeout: 900000 })
for (const test of ['utf16_replacements_share_w03_grapheme_boundaries',
  'marked_text_survives_a_controlled_redraw_and_reattachment_rejects_retired_editor',
  'canceled_edit_and_malformed_ranges_cannot_consume_a_newer_edit',
  'editor_input_rejects_unacknowledged_wrong_generation_and_duplicate_packets',
  'korean_recomposition_preserves_value_and_composition_event_order',
  'unmark_supersedes_controlled_writes_from_earlier_composition',
  'compound_jongseong_replacement_keeps_utf16_marks_and_paste_selection',
  'queued_native_edit_discards_the_late_controlled_render_before_dispatch',
  'paste_default_and_multiline_selection_are_revision_safe']) assert(host.includes(test + ' ... ok'), test)

function verify(trace) {
  writeFileSync(join(out, 'host.log'), host)
  writeFileSync(join(out, 'fixture.js'), sourceBytes)
  return checkEditorTrace(trace, { sha, digest, platform })
}

if (platform === 'ios') {
  withSimulator('W08', ({ project, sim, test }) => {
    for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) {
      copyFileSync(join('tests/ime/ios', file), join(project, 'platforms/ios/RuntimeTests/App', file))
    }
    copyFileSync(source, join(project, 'contracts/fixtures/render.js'))
    const application = 'dev.domport.playground'
    try {
      const { names, device } = test('ime', ['testHostedComposition'], 'RuntimeUITests/testHostedComposition')
      const app = sim('get_app_container', application, 'app')
      assert(sourceBytes.equals(readFileSync(join(app, 'render.js'))))
      const trace = join(sim('get_app_container', application, 'data'), 'Documents/ime.json')
      copyFileSync(trace, join(out, 'ime.json'))
      const path = join(out, 'ime-attachments')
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
        const trace = join(sim('get_app_container', application, 'data'), 'Documents/ime.json')
        if (existsSync(trace)) copyFileSync(trace, join(out, 'ime.json'))
        sim('io', 'screenshot', join(out, 'failure.png'))
      } catch {}
      throw error
    }
  })
} else {
  const { runAndroid } = await import('./android/run.mjs')
  await runAndroid({ out, sha, stage, platform, source, verify })
}
