import assert from 'node:assert/strict'

// Use the same phase sequence for the native capture, its receipt and the
// independent archive replay. Android queues a second history traversal.
export function lifecyclePhases(platform) {
  assert(['ios', 'android'].includes(platform))
  const phases = ['Before EOF', 'Interactive', 'Ready', 'Styled first', 'Restored']
  if (platform === 'android') phases.push('Returned')
  return phases
}

// Each observation must extend one history in one Activity. A system
// dialog may steal focus without pausing or destroying the Activity.
export function verifyAndroidProgress(previous, result, index) {
  assert.match(result.session, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  assert.equal(typeof result.focused, 'boolean')
  assert.equal(result.error, null)
  if (previous) {
    assert.equal(result.session, previous.session, 'Lifecycle Activity restarted')
    assert.deepEqual(result.frames.slice(0, previous.frames.length), previous.frames,
      'Previously presented frames changed')
  }
  assert(result.frames.length <= index + 1, 'Unexpected transition without a tap')
  assert.deepEqual(result.frames.map(row => row.phase), lifecyclePhases('android').slice(0, result.frames.length))
  return result.frames.length === index + 1 && result.focused
}

// Pair the UIKit hit with the event returned after dp_click. A delivered
// native command alone is insufficient. The independent HTTP trace and the
// next committed phase still have to prove the trusted DOM action.
export function verifyIOSTaps(frames, input) {
  const phases = lifecyclePhases('ios').slice(0, -1)
  assert(Array.isArray(input))
  assert.equal(input.length, 2 * phases.length)
  let last = 0n
  for (const [i, phase] of phases.entries()) {
    const { stage, phase: observed, hit, inside, ...tap } = input[i * 2]
    assert.equal(stage, 'recognized')
    assert.equal(observed, phase)
    assert.equal(hit, true)
    assert.equal(inside, true)
    assert.equal(tap.surface, 7)
    assert.equal(tap.generation, frames[i].generation)
    assert(Number.isSafeInteger(tap.revision) && tap.revision >= frames[i].revision)
    if (frames[i + 1].generation === tap.generation) assert(tap.revision < frames[i + 1].revision)
    assert(Number.isSafeInteger(tap.view) && tap.view > 1)
    assert(Number.isFinite(tap.x) && Number.isFinite(tap.y))
    assert(typeof tap.ns === 'string' && /^[1-9][0-9]*$/.test(tap.ns))
    const time = BigInt(tap.ns)
    assert(time > last && time > BigInt(frames[i].presentationNs))
    last = time
    assert.deepEqual(input[i * 2 + 1], { stage: 'delivered', ...tap })
  }
}

export function verifyLifecycle(platform, frames, log) {
  const phases = lifecyclePhases(platform)
  assert.deepEqual(frames.map(f => f.phase), phases)
  const [first, second, ready, css, restored] = frames
  for (const [i, frame] of frames.entries()) {
    for (const value of [frame.generation, frame.revision, frame.presentationRevision, frame.created]) {
      assert(Number.isSafeInteger(value) && value > 0)
    }
    assert(typeof frame.presentationNs === 'string' && /^[1-9][0-9]*$/.test(frame.presentationNs))
    assert(frame.presentationRevision > 0 && frame.presentationRevision <= frame.revision)
    assert(BigInt(frame.presentationNs) > 0n)
    if (i === 0) continue
    const old = frames[i - 1]
    if (old.generation === frame.generation) {
      assert.equal(frame.presentationNs, old.presentationNs)
      assert.equal(frame.presentationRevision, old.presentationRevision)
    } else assert(BigInt(frame.presentationNs) > BigInt(old.presentationNs))
  }
  assert(first.generation > 0 && first.generation === second.generation && first.generation === ready.generation)
  assert(first.revision > 0 && first.revision < second.revision && second.revision < ready.revision)
  // This fixture commits exactly one styled navigation and one Back.
  // A skipped generation indicates an unobserved replacement document.
  assert.equal(css.generation, ready.generation + 1)
  assert.equal(restored.generation, css.generation + 1)
  assert(restored.revision > ready.revision)
  assert(Number.isSafeInteger(restored.completeRequest) && restored.completeRequest > 0)
  assert.equal(restored.created, ready.created)
  assert.equal(restored.images, 2)
  // The button is inside its own overflow box on a tall document. History
  // traversal must reattach both scroll planes exactly once.
  for (const frame of frames.filter(f => ['Ready', 'Restored', 'Returned'].includes(f.phase))) {
    assert.equal(frame.viewports, 2, 'scroll depth at ' + frame.phase + ' was ' + frame.viewports)
    assert.equal(frame.sameViewports, true, 'replaced a viewport at ' + frame.phase)
  }
  assert.equal(platform === 'ios' ? restored.font : restored.advance, platform === 'ios' ? ready.font : ready.advance)
  assert.equal(first.images, 1)
  assert.equal(ready.images, 2)
  if (platform === 'ios') {
    assert.notEqual(first.font, 'DomportTestSquare')
    assert.equal(ready.font, 'DomportTestSquare')
  } else {
    assert(Math.abs(first.advance - 76) > 1 && Math.abs(first.emAdvance - 76) > 1)
    const returned = frames[5]
    assert.equal(returned.generation, restored.generation + 2)
    assert.equal(returned.queuedGeneration, returned.generation)
    assert(Number.isSafeInteger(returned.completeRequest) && returned.completeRequest > restored.completeRequest)
    assert.equal(returned.created, ready.created)
    assert(returned.revision > restored.revision)
    assert.equal(returned.images, ready.images)
    for (const frame of [ready, restored, returned]) {
      assert(Math.abs(frame.emAdvance - 76) < .1)
      assert(frame.density > 0 && Math.abs(frame.advance - 76) * frame.density <= 4)
    }
  }
  assert(frames.filter(f => f !== css).every(f => Math.abs(f.width - 208) < 1))
  assert(Math.abs(css.width - 123) < 1 && Math.abs(css.height - 63) < 1)
  const at = name => {
    const entries = log.filter(e => e.name === name)
    assert.equal(entries.length, 1, name)
    assert(Number.isFinite(entries[0].ms) && entries[0].ms >= 0)
    return entries[0].ms
  }
  assert(!log.some(e => e.name.startsWith('error')))
  if (platform === 'android') {
    assert(at('request /bounce') > at('end /held.css'))
    assert(at('end /bounce') >= at('request /bounce'))
  } else assert(!log.some(e => e.name.endsWith(' /bounce')))
  for (const path of ['early.png', 'hero.png', 'square.woff2', 'delayed.js']) {
    assert(at('request /' + path) < at('open tail'))
  }
  const order = ['request /article', 'end /early.png', 'request /continue', 'open tail', 'end /article',
    'request /finish', 'open async', 'end /square.woff2', 'end /hero.png', 'end /delayed.js',
    'request /blocked', 'end /blocked', 'styles blocked', 'end /held.css'].map(at)
  assert.deepEqual(order, order.slice().sort((a, b) => a - b))
  assert(at('request /parsed.png') < at('styles blocked'))
  assert(at('request /held.css') < at('styles blocked'))
  assert(at('end /article') > at('request /article'))
  assert(at('end /held.css') - at('styles blocked') >= 1700)
  return { frames, streamHeldMs: at('end /article') - at('request /article'),
    stylesheetHeldMs: at('end /held.css') - at('styles blocked'), trace: 'http.json' }
}

export function verifyLifecycleArchive(platform, data, requests, native) {
  assert.equal(data.platform, platform)
  if (platform === 'ios') {
    assert(native && Array.isArray(native.frames) && Array.isArray(native.input))
    assert.deepEqual(data.frames, native.frames)
    assert.deepEqual(data.input, native.input)
    verifyIOSTaps(data.frames, data.input)
  } else {
    assert(native && Array.isArray(native.samples))
    const { samples } = native
    assert.equal(samples.length, lifecyclePhases('android').length)
    for (const [i, sample] of samples.entries()) {
      assert.equal(sample.sha, data.sha)
      assert.equal(sample.session, data.session)
      assert(verifyAndroidProgress(samples[i - 1], sample, i))
    }
    assert.deepEqual(samples.at(-1).frames, data.frames)
  }
  const measured = verifyLifecycle(platform, data.frames, requests)
  assert.equal(data.trace, measured.trace)
  assert.equal(data.stylesheetHeldMs, measured.stylesheetHeldMs)
  assert.equal(data.streamHeldMs, measured.streamHeldMs)
}
