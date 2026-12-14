import assert from 'node:assert/strict'

export function verify(trace, requests, base, platform) {
  const of = type => trace.filter(row => row.type === type)
  const nav = kind => of('navigation').filter(item => item.kind === kind)
  const paths = kind => nav(kind).map(event => {
    const url = new URL(event.url)
    assert.equal(url.origin, base)
    return url.pathname + url.hash
  })
  assert.equal(of('error').length + of('unexpected-completion').length, 0)
  assert.deepEqual(of('closed').map(event => event.status), [0])
  assert.equal(trace.at(-1).type, 'closed')
  assert.deepEqual(of('grant').map(v => [v.generation, v.name]), [[1, 'domport.haptics'], [1, 'domport.haptics']])
  assert.deepEqual(of('late').map(v => v.count), [2])
  assert.equal(of('retire').filter(event => event.old === 1).length, 1)
  assert(trace.indexOf(of('retire')[0]) < trace.indexOf(of('late')[0]))
  assert.deepEqual(of('preserved').map(v => v.phase), ['cancelled', 'empty', 'download', 'failed'])
  const home = '/folder/home', next = '/folder/next'
  const pages = [home, next, home, next, home, '/submit', '/missing', '/fail-once', home]
  const initiated = ['/start', next, home, next, home, '/submit', '/slow', '/no-content',
    '/download', '/missing', '/fail-once', '/fail-once', '/slow', home]
  assert.deepEqual(paths(1), initiated)
  assert.deepEqual(paths(2), pages)
  assert.deepEqual(paths(4), pages)
  assert.deepEqual(paths(3), [next + '#held', next, home + '#marker'])
  assert.deepEqual(paths(5), ['/no-content'])
  assert.deepEqual(paths(6), ['/download'])
  assert.deepEqual(paths(7), ['/fail-once'])
  assert.deepEqual(paths(8), ['/slow', '/slow'])
  const inFlight = of('in-flight')
  assert.deepEqual(inFlight.map(event => event.order), [1, 2])
  for (const [index, cancelled] of nav(8).entries()) {
    const start = nav(1).find(row => row.request === cancelled.request)
    assert(start && trace.indexOf(start) < trace.indexOf(inFlight[index]))
    assert(trace.indexOf(inFlight[index]) < trace.indexOf(cancelled))
  }
  assert.deepEqual(nav(5).map(v => v.http), [204])
  assert.deepEqual(nav(2).map(v => v.http), pages.map(url => url === '/missing' ? 404 : 200))
  const commits = nav(2)
  const generations = commits.map(v => v.document)
  const starts = nav(1)
  assert.equal(new Set(starts.map(v => v.request)).size, starts.length)
  assert.equal(starts.length, commits.length + 5)
  for (const start of starts) {
    // A JS history mutation after COMPLETE is a notification on the current
    // document, with its existing request ID and no additional HTTP request.
    const kinds = of('navigation').filter(v => v.request === start.request && v.kind !== 3).map(v => v.kind)
    assert([[1, 2, 4], [1, 5], [1, 6], [1, 7], [1, 8]].some(seq => String(seq) === String(kinds)),
      'Late or duplicate navigation callback ' + JSON.stringify(kinds))
  }
  assert.deepEqual(nav(4).map(v => v.document), generations)
  assert.deepEqual(nav(4).map(v => v.http), commits.map(v => v.http))
  assert.deepEqual(nav(4).map(v => v.request), commits.map(v => v.request))
  assert.deepEqual(commits.map(v => v.generation), generations)
  assert(generations.every((n, i) => n > (generations[i - 1] ?? 1)))
  assert.deepEqual(of('tap').map(v => v.generation), [generations[0], generations[4], generations[4]])
  assert.deepEqual(of('stale').map(v => v.old), [generations[0]])
  const [held, back, fragment] = nav(3)
  assert.deepEqual([held.document,back.document], [generations[1], generations[1]])
  assert.deepEqual([held.generation,back.generation], [generations[1], generations[1]])
  assert.equal(new Set([held.request,back.request,commits[1].request]).size,3)
  assert(trace.indexOf(commits[1]) < trace.indexOf(held))
  assert(trace.indexOf(held) < trace.indexOf(back))
  assert(trace.indexOf(back) < trace.indexOf(nav(4)[1]))
  assert.equal(fragment.document, generations[4])
  assert.equal(fragment.generation, generations[4])
  assert(trace.indexOf(fragment) > trace.indexOf(nav(4)[4]))
  assert(trace.indexOf(fragment) < trace.indexOf(starts[5]))
  assert.deepEqual(of('preserved').map(v => v.generation),
    [generations[5], generations[5], generations[5], generations[6]])
  const frames = of('frame')
  assert.deepEqual(frames.map(v => v.generation), [1, ...generations])
  assert.deepEqual(of('mount').map(v => v.generation), [1, ...generations])
  for (const [i, frame] of frames.entries()) {
    const mount = of('mount')[i]
    assert(BigInt(frame.clock) > BigInt(mount.clock))
    assert(frame.revision >= mount.revision && mount.revision > 0)
    assert(frame.views.every(view => !/WebView/i.test(view.class)))
    assert(frame.views.some(view => view.class.includes(platform === 'ios' ? 'DomportView' : 'dev.domport.DomportView')))
  }
  const body = frames.slice(1).map(frame => frame.views.filter(v => v.w > 0 && v.h > 0).map(v => v.text))
  assert(body.flat().every(text => !['Stale', 'Unexpected grant'].includes(text)))
  const expected = ['Next page', 'Next page', 'Next page', 'Next page', 'Next page', 'Submitted',
    'Missing', 'Recovered', 'Next page']
  for (let i = 0; i < expected.length; i++) assert(body[i].includes(expected[i]), 'No content for ' + expected[i])
  const load = nav(2).at(-1)
  assert(BigInt(of('ready').at(-1).timeNs) - BigInt(load.timeNs) > 1000000000n)
  assert.deepEqual(requests.map(v => v.url), ['/start', home, ...initiated.slice(1)])
  assert.equal(requests[0].cookie, '')
  assert(requests.filter(v => v.url !== '/submit').every(v => v.method === 'GET' && v.body === ''))
  const form = requests.find(v => v.url === '/submit')
  assert.equal(form.method, 'POST')
  assert.equal(form.body, 'answer=42')
  assert(form.cookie.includes('session=visit'))
  assert(requests.slice(1).every(v => v.cookie.includes('session=visit') && !v.url.includes('#')))
  return { pages, generations, grants: of('grant').length, frameCount: frames.length, taps: of('tap').length,
    cancelled: nav(8).length, staleInputsRejected: of('stale').length, lateReplies: of('late')[0].count }
}
