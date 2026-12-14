import assert from 'node:assert/strict'
import { scenarios } from './probes.mjs'

function one(list, condition, key) {
  const hits = list.filter(condition)
  assert.equal(hits.length, 1, key + ' must occur exactly once')
  return hits[0]
}

function increasing(values, label) {
  assert.ok(values.every((value, i) => i === 0 || value > values[i - 1]), label + ' out of order')
}

function clientURL(value) {
  return new URL(value).pathname.split('/').at(-1)
}

function verifyPage(trace, report, generation) {
  assert.equal(report.id, trace.id)
  assert.equal(report.generation, generation)
  const { events, resources } = report
  const names = events.map(e => e.name)
  const event = name => one(events, e => e.name === name, name)
  const resource = name => one(resources, e => clientURL(e.url) === name, name + ' timing')
  const request = name => one(trace.requests, e => e.name === name, name + ' request')
  const response = name => one(trace.responses, e => e.name === name && e.event === 'finish', name + ' response')
  function ordered(...keys) {
    keys.forEach(event)
    increasing(keys.map(key => names.indexOf(key)), keys.join(' → '))
  }
  function reversal(early, late) {
    const first = response(early)
    const last = response(late)
    assert.equal(first.status, 200)
    assert.equal(last.status, 200)
    increasing([BigInt(first.ns), BigInt(last.ns)], 'Server ' + early + ' before ' + late)
    const earlier = resource(early)
    const later = resource(late)
    increasing([0, earlier.end, later.end], 'Resource Timing ' + early + ' before ' + late)
  }

  for (const [i, item] of events.entries()) {
    assert.equal(item.id, trace.id, 'Stale navigation')
    assert.equal(item.generation, generation, 'Stale document')
    assert.ok(!item.name.startsWith('forbidden'), 'Prohibited execution ' + item.name)
    assert.ok(Number.isFinite(item.at) && item.at >= 0 && (!i || item.at >= events[i - 1].at))
  }
  assert.equal(new Set(names).size, names.length, 'Duplicate event')
  ordered('loading', 'interactive', 'DOMContentLoaded', 'complete', 'load')
  for (const name of ['loading','interactive','complete']) assert.equal(event(name).state, name)
  assert.equal(event('DOMContentLoaded').state, 'interactive')
  assert.equal(event('load').state, 'complete')
  const allowed = ['loading', 'interactive', 'DOMContentLoaded', 'complete', 'load']
  function requireAll(...extra) {
    assert.deepEqual(names.toSorted(), [...allowed, ...extra].sort(), 'Event inventory')
  }

  switch (trace.scenario) {
    case 'fast':
    case 'reverse-early':
    case 'reverse-late':
      requireAll('inline-defer','classic','classic-microtask','parsed-tail','A','module','B','async','dual')
      ordered('loading','inline-defer','classic','classic-microtask','parsed-tail',
        'interactive','A','module','B','DOMContentLoaded')
      for (const name of ['async','dual']) ordered('loading',name,'complete')
      assert.equal(event('inline-defer').data, false)
      assert.equal(event('classic').state, 'loading')
      assert.deepEqual(event('classic').data, { width:'123px', offset:123, sentinel:false, src:'classic.js' })
      assert.equal(event('module').data, true)
      for (const name of ['a.js','b.js','module.js','async.js','dual.js','classic.js']) {
        assert.equal(response(name).status, 200)
        assert.ok(resource(name).end <= event('load').at + 5)
      }
      for (const css of ['first.css','second.css']) {
        assert.ok(report.styles.some(style => style.href === css && style.attached))
        assert.ok(report.discovery.some(item => item.tag === 'link' && item.url === css))
      }
      if (trace.scenario.startsWith('reverse')) {
        reversal('b.js', 'a.js')
        reversal('second.css', 'first.css')
        assert.ok(resource('first.css').end <= event('classic').at + 5)
        if (trace.scenario === 'reverse-early') {
          assert.ok(resource('async.js').end < resource('a.js').end)
        } else {
          assert.ok(resource('async.js').end >= event('DOMContentLoaded').at)
        }
      }
      break
    case 'stream':
    case 'stream-gzip': {
      requireAll('early-access','tail')
      ordered('loading','early-access','tail','interactive')
      assert.equal(event('early-access').state, 'loading')
      const at = name => BigInt(one(trace.signals, s => s.name === name, name).ns)
      increasing([at('first-chunk'), BigInt(request('ack.png').ns), at('release:tail'),
        at('eof'), BigInt(response('index.html').ns)], 'Streaming HTTP')
      assert.equal(response('ack.png').status, 200)
      break
    }
    case 'dynamic':
      requireAll('write-start','written','write-end','insert:first.js','insert:last.js','insert:natural.js',
        'dynamic-A','dynamic-B','natural','detached')
      ordered('write-start','written','write-end','interactive')
      ordered('insert:first.js','insert:last.js','insert:natural.js','interactive')
      for (const n of ['first.js','last.js','natural.js']) assert.equal(event('insert:' + n).data, n === 'natural.js')
      ordered('dynamic-A','dynamic-B','complete')
      ordered('natural','complete')
      ordered('detached','complete')
      reversal('last.js', 'first.js')
      break
    case 'modules':
      requireAll('leaf','root','graph','tla-start','after-module','failed:broken','async-module','imported','tla-end')
      ordered('interactive','leaf','root','graph','tla-start','after-module','DOMContentLoaded')
      ordered('tla-start', 'tla-end')
      ordered('graph','imported')
      ordered('async-module','complete')
      assert.equal(event('imported').data, 42)
      assert.equal(event('graph').data, 42)
      assert.equal(response('module-missing.mjs').status, 404)
      assert.ok(!trace.requests.some(e => e.name === 'forbidden.js'))
      break
    case 'errors':
      requireAll('failed:missing','failed:mime','failed:cors','allowed','failed:integrity','valid-integrity',
        'failed:certificate','before-error','exception','recovered','recovered-microtask','policy')
      ordered('failed:missing','failed:mime','failed:cors','allowed','failed:integrity','valid-integrity',
        'failed:certificate','before-error','exception','recovered','recovered-microtask','interactive')
      assert.equal(response('missing.js').status, 404)
      assert.equal(request('allowed.js').origin, 'foreign')
      assert.equal(request('allowed.js').credential, true)
      // A speculative request may be discarded and retried after a CORS
      // failure. Neither attempt may carry a cookie or execute the body.
      const denied = trace.requests.filter(r => r.name === 'denied.js')
      assert.ok(denied.length && denied.every(r => !r.credential && r.origin === 'foreign'))
      assert.ok(!trace.requests.some(r => r.name === 'forbidden.js' || r.origin === 'untrusted'))
      assert.equal(event('policy').data, 'inline')
      break
    case 'cache':
      requireAll('cached')
      ordered('loading', 'cached', 'interactive')
      assert.equal(response('cache.js').status, 200)
      if (generation === 2 && resource('cache.js').transfer !== undefined) assert.equal(resource('cache.js').transfer, 0)
      break
    case 'abort':
      requireAll('replacement')
      assert.equal(generation, 2)
      assert.ok(BigInt(request('abandoned.js').ns) < BigInt(request('replacement.html').ns))
      assert.ok(!trace.requests.some(r => r.name === 'stale'))
      // An HTTP forwarder may drain the old socket after the browser releases
      // it. A late completion must occur after the replacement has committed.
      const old = one(trace.responses, r => r.name === 'abandoned.js', 'Retired script')
      if (old.event !== 'cancel') {
        assert.equal(old.event, 'finish')
        assert.equal(request('retired').method, 'POST')
        assert.ok(BigInt(old.ns) > BigInt(response('replacement.html').ns))
      }
      break
    case 'data':
      requireAll('data-frame')
      assert.deepEqual(event('data-frame').data, { status:'loading', seen:true, later:false })
      break
    default:
      assert.fail('Unknown scenario')
  }
}

export function validate(trace) {
  assert.ok(scenarios.includes(trace.scenario))
  assert.deepEqual(trace.errors, [])
  const generations = trace.scenario === 'cache' ? [1,2] : trace.scenario === 'abort' ? [2] : [1]
  assert.equal(trace.reports.length, generations.length)
  generations.forEach((n, i) => verifyPage(trace, trace.reports[i], n))
  verifyPresentations(trace, generations.at(-1))
}

function timestamp({ ns }) {
  assert.match(ns, /^[1-9][0-9]*$/)
  return BigInt(ns)
}

export function verifyPresentations({ scenario, signals, presentations }, finalGeneration) {
  const stream = scenario.startsWith('stream')
  const reverse = scenario.startsWith('reverse')
  const expected = [...(stream ? ['pre-eof'] : reverse ? ['css-blocked'] : []), 'complete']
  assert.deepEqual(presentations.map(frame => frame.stage), expected)
  for (const frame of presentations) {
    assert.equal(frame.path, scenario + '-' + frame.stage + '.png')
    assert.match(frame.sha256, /^[0-9a-f]{64}$/)
    assert.ok(Number.isSafeInteger(frame.pixels))
    assert.ok(frame.stage === 'css-blocked' ? frame.pixels === 0 : frame.pixels > 2500)
  }
  const at = name => timestamp(one(signals, signal => signal.name === name, name))
  const releases = signals.filter(signal => signal.name.startsWith('release:'))
  const order = []
  if (stream || reverse) {
    assert.equal(releases.length, 1)
    order.push(at(reverse ? 'finish:second.css' : 'request:ack.png'), timestamp(presentations[0]),
      at(reverse ? 'release:css' : 'release:tail'))
  } else {
    assert.equal(releases.length, 0)
  }
  order.push(at('report:' + finalGeneration), timestamp(presentations.at(-1)))
  increasing(order, scenario + ' presentation')
}

export function negativeChecks(trace) {
  assert.equal(trace.scenario, 'reverse-early')
  validate(trace)
  const tested = []
  for (const before of [true,false]) {
    const variant = structuredClone(trace)
    const events = variant.reports[0].events
    const [item] = events.splice(events.findIndex(e => e.name === 'async'),1)
    const i = events.findIndex(e => e.name === 'DOMContentLoaded') + (before ? 0 : 1)
    item.at = events[i].at
    item.state = 'interactive'
    events.splice(i,0,item)
    validate(variant)
  }
  const reject = (name, mutate) => {
    const copy = structuredClone(trace)
    const events = copy.reports[0].events
    const event = key => events.find(e => e.name === key)
    mutate({ copy, event, events })
    assert.throws(() => validate(copy), name)
    tested.push(name)
  }
  reject('reversed execution', ({ event }) => { event('A').name = 'tmp'; event('B').name = 'A'; event('tmp').name = 'B' })
  reject('premature sentinel', ({ event }) => { event('classic').data.sentinel = true })
  reject('premature load', ({ event }) => { event('complete').name = 'tmp'; event('load').name = 'complete'; event('tmp').name = 'load' })
  reject('stale generation', ({ event }) => { event('module').generation-- })
  reject('stale navigation', ({ event }) => { event('async').id = 'previous' })
  reject('omission', ({ events }) => { events.pop() })
  reject('duplicate', ({ events }) => { events.push(events.at(-1)) })
  reject('server completion mismatch', ({ copy }) => { copy.responses.find(r => r.name === 'a.js').ns = '1' })
  reject('client timing mismatch', ({ copy }) => { copy.reports[0].resources.find(r => r.url.endsWith('/a.js')).end = 0 })
  reject('premature presentation', ({ copy }) => { copy.presentations[0].pixels = 5000 })
  return tested
}
