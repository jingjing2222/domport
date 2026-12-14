import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { overflowPixels, stickyPixels } from './pixel.mjs'
import { withSimulator } from '../../platforms/ios/RuntimeTests/simulator.mjs'

process.chdir(fileURLToPath(new URL('../../', import.meta.url)))
const { values } = parseArgs({ options: Object.fromEntries(
  ['out', 'sha', 'platform', 'stage', 'base', 'head'].map(name => [name, { type: 'string' }])) })
const { out, sha, stage, platform } = values
const source = 'tests/scroll/assets/fixture.js'
const sourceBytes = readFileSync(source)
const digest = createHash('sha256').update(sourceBytes).digest('hex')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(sha, git('rev-parse', 'HEAD'))
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dirty tracked source')
assert(['ios', 'android'].includes(platform))
assert(['integration', 'w13', 'main', 'candidate'].includes(stage))

// The two true-host lanes also exercise invalid/stale input and canceled
// activation on the shared VM. A filtered suite with no tests is a failure.
const host = execFileSync('cargo', ['test', '--locked', '-p', 'domport-core', '-p', 'domport-runtime',
  '-p', 'domport-ffi', '--lib', 'pointer::'], { encoding: 'utf8', timeout: 900000 })
for (const test of ['mobile_fixture_uses_inverse_coordinates_and_reports_native_inertia',
  'short_scroll_containers_retain_per_axis_overscroll_boundaries',
  'disabled_fieldset_skips_trusted_click_and_focus_except_in_first_legend',
  'compatibility_handlers_can_move_a_control_out_of_the_first_legend',
  'checkbox_activation_notifies_even_when_a_click_listener_resets_its_value',
  'scripted_checkbox_cancels_mixed_state_and_limits_reentry_to_the_same_control',
  'inherited_disabled_state_is_live_for_scripted_focus_and_click',
  'canceled_radio_click_rechecks_the_inclusive_group_in_its_own_tree',
  'radio_activation_uses_explicit_form_owners_during_click_and_rollback',
  'offsets_use_the_transformed_targets_padding_edge_even_when_bubbling',
  'nested_contact_enters_each_ancestor_and_leaves_in_reverse_order',
  'capture_handoffs_recheck_the_pending_target_after_lost_listeners',
  'pen_contact_captures_across_hits_without_sending_legacy_touch_events',
  'capture_requests_inside_got_apply_on_the_next_sample_without_losing_notifications',
  'changing_capture_crosses_only_unshared_element_boundaries',
  'scroll_lease_replay_and_programmatic_reply_are_guarded_by_revision',
  'cancelable_touch_and_radio_activation_defer_focus_and_restore_the_previous_group',
  'bordered_scroll_uses_the_padding_edges_for_hits_and_sticky_geometry',
  'input_plan_tracks_transformed_fixed_boxes_and_per_axis_clips',
  'viewport_intersects_html_and_body_actions_without_restricting_inner_scrollers',
  'touch_action_intersects_parent_and_target_constraints']) assert(host.includes(test + ' ... ok'), test)

function verify(trace) {
  writeFileSync(join(out, 'host.log'), host)
  writeFileSync(join(out, 'fixture.js'), sourceBytes)
  assert.equal(trace.sha, sha)
  assert.equal(trace.digest, digest)
  assert.equal(trace.error, '')
  assert.equal(trace.phase, 'Finished')
  if (platform === 'ios') {
    assert.deepEqual(trace.pinnedHits, [true, true, true, true], 'Pinned sibling order and ancestor clips')
    assert.deepEqual(trace.borderHits, [true, true, true, true, true], 'Border and content hit targets')
  } else {
    const expected = [10, 6, 80, 20, -14, -8, 24, 14]
    assert.equal(trace.borderGeometry.length, expected.length)
    expected.forEach((css, i) => assert(Math.abs(trace.borderGeometry[i] - css) < 1,
      'Incorrect border geometry at ' + i + ': ' + trace.borderGeometry))
  }
  assert(trace.same && trace.creationCount >= 71)
  assert.equal(trace.generation, 1)
  const script = JSON.parse(trace.output)
  assert.deepEqual(script.edgeDown, ['child', 'border'])
  assert.equal(script.shortDown, 1, 'Expected trusted drag on the short panel')
  assert.equal(script.afterShort, 0, 'An empty contained panel scrolled the outer list')
  assert.equal(script.turnedDown, 1, 'The pan must begin on the counter-oriented child')
  const turned = trace.events.filter(e => e.view === 80 && e.phase === 'drag')
  assert(turned.length > 0 && script.rotatedMax > 15, 'No local scrolling after horizontal drag on rotated box')
  assert(turned.every(e => Math.abs(e.x) < 1), 'Rotated viewport moved along its local X axis')
  if (platform === 'android') {
    assert(Math.abs(turned.at(-1).y - 28) < 1, '56 screen pixels must map to 28 local pixels')
  }
  assert.deepEqual(trace.taps, [78, 77, 6, 6, 7], 'Native dispatch must respect the clipping edge')
  assert.deepEqual(script.edgeClicks, script.edgeDown, 'Click and pointer targets disagree on the border')
  assert(script.panelMax > 36 && script.panelDrift < 1, 'Hidden axis moved ' + script.panelDrift)
  assert(script.innerDrift < 1, 'Pan-y moved horizontally by ' + script.innerDrift)
  for (const [view, x] of [[75, 24], [5, 0]]) {
    const samples = trace.events.filter(e => e.view === view && ['drag', 'momentum'].includes(e.phase))
    assert(samples.length >= 2 && samples.every(e => Math.abs(e.x - x) < 1),
      'Disallowed native pan axis on viewport ' + view)
  }
  for (const name of ['down', 'capture', 'released', 'clicks', 'output']) assert.equal(script[name], 1, name)
  assert(script.moved >= 1 && script.focus)
  assert.deepEqual(script.nestedFocus, [false, true])
  assert.equal(script.nestedHits.length, 2)
  for (const [offset, position] of script.nestedHits) {
    assert(position > 40 && Math.abs(offset - position - 50) < 2, 'Scrolled hit was not rebased')
  }
  assert.equal(script.cancelled, 2)
  assert.equal(script.touchCancelled, 2)
  assert.equal(script.beforeOuter, 0)
  assert(Math.abs(script.afterScript - 37) < 1)
  assert(script.innerMax > 40 && script.stickyError < 1)
  assert.equal(script.hit.length, 4)
  assert.equal(script.clickPoint.length, 2)
  assert(Math.abs(script.clickPoint[0] - 120) < 2 && Math.abs(script.clickPoint[1] - 264) < 2)
  for (const [index, expected] of [120, 264, 40, 16].entries()) {
    assert(Math.abs(script.hit[index] - expected) < 2, 'Incorrect transformed pointer coordinate ' + index)
  }
  assert(script.blockedMs >= 200 && script.finalPosition > 170)
  assert(trace.events.every(e => e.main))
  assert(trace.frames.every(f => f.main && f.same && f.viewCount === trace.creationCount && Math.abs(f.sticky) < 1))
  const busy = trace.events.find(e => e.phase === 'processed' && e.view === 2 && Number(e.duration) >= 200e6)
  assert(busy, 'Missing independent long document turn')
  const start = BigInt(busy.time)
  const during = event => BigInt(event.time) > start && BigInt(event.time) < start + BigInt(busy.duration)
  const frames = trace.frames.filter(during)
  const motion = trace.events.filter(e => e.view === 2 && e.phase === 'momentum' && during(e))
  assert(frames.length >= 3 && motion.length >= 3, 'Native inertia stalled during JS')
  assert(frames.at(-1).y - frames[0].y > 5)
  const end = trace.events.find(e => e.view === 2 && e.phase === 'end')
  const processed = trace.events.find(e => e.view === 2 && e.phase === 'processedEnd')
  assert(end && end.sequence === processed?.sequence && Math.abs(end.y - script.finalPosition) < 1)
  assert(trace.events.some(e => e.view === 5 && e.phase === 'script' && Math.abs(e.y - 37) < 1))
  assert(trace.events.some(e => e.view === 5 && e.phase === 'processedEnd' && e.y > 40))
  const native = trace.events.filter(e => ['drag', 'momentum', 'end', 'script'].includes(e.phase))
  assert(native.every((e, index) => e.sequence === index + 1))
  return { engine: 'domport', host: 'runtime', adapter: platform === 'ios' ? 'uikit' : 'android-view',
    physical: false, fallback: false, hostTests: 'host.log', fixtureSha256: digest, script, longTurnNs: busy.duration, framesDuringJS: frames.length,
    nativeMomentumSamples: motion.length, distanceDuringJS: frames.at(-1).y - frames[0].y,
    physicalObservation: 'NOT RUN', raw: 'scroll.json' }
}

if (platform === 'ios') {
  withSimulator('W07', ({ project, sim, test }) => {
    for (const file of ['RuntimePlayground.swift', 'RuntimeUITests.swift']) {
      copyFileSync(join('tests/scroll/ios', file), join(project, 'platforms/ios/RuntimeTests/App', file))
    }
    copyFileSync(source, join(project, 'contracts/fixtures/render.js'))
    const application = 'dev.domport.playground'
    try {
      const { names, device } = test('scroll', ['testNestedNativeMomentum'], 'RuntimeUITests/testNestedNativeMomentum')
      const app = sim('get_app_container', application, 'app')
      assert(sourceBytes.equals(readFileSync(join(app, 'render.js'))))
      const trace = join(sim('get_app_container', application, 'data'), 'Documents/scroll.json')
      copyFileSync(trace, join(out, 'scroll.json'))
      const path = join(out, 'scroll-attachments')
      const files = JSON.parse(readFileSync(join(path, 'manifest.json'))).flatMap(row => row.attachments)
      const image = label => join(path, files.find(file =>
        file.suggestedHumanReadableName.startsWith(label + '_') && file.exportedFileName.endsWith('.png')).exportedFileName)
      for (const row of files.filter(file => file.exportedFileName.endsWith('.txt'))) {
        assert(!/WKWebView|UIWebView/.test(readFileSync(join(path, row.exportedFileName), 'utf8')))
      }
      const colors = stickyPixels(image('first'), image('final'), 3 * (16 + 120), 3 * (125 + 20))
      const overflow = overflowPixels(image('first'), 3 * 16, 3 * 125, 3)
      return { names, device, stickyPixels: colors, overflow, ...verify(JSON.parse(readFileSync(trace))) }
    } catch (error) {
      try {
        const trace = join(sim('get_app_container', application, 'data'), 'Documents/scroll.json')
        if (existsSync(trace)) copyFileSync(trace, join(out, 'scroll.json'))
        sim('io', 'screenshot', join(out, 'failure.png'))
      } catch {}
      throw error
    }
  })
} else {
  const { runAndroid } = await import('./android/run.mjs')
  await runAndroid({ out, sha, stage, platform, source, verify })
}
