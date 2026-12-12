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
  assert.deepEqual(paths(2), pages)
  assert.deepEqual(paths(4), pages)
  assert.deepEqual(paths(3), [home + '#marker'])
  assert.deepEqual(paths(5), ['/no-content'])
  assert.deepEqual(paths(6), ['/download'])
  assert.deepEqual(paths(7), ['/fail-once'])
  assert.deepEqual(paths(8), ['/slow', '/slow'])
  assert.deepEqual(nav(5).map(v => v.http), [204])
  assert.deepEqual(nav(2).map(v => v.http), pages.map(url => url === '/missing' ? 404 : 200))
  const commits = nav(2)
  const generations = commits.map(v => v.document)
  const starts = nav(1)
  assert.equal(new Set(starts.map(v => v.request)).size, starts.length)
  assert.equal(starts.length, commits.length + 5)
  for (const start of starts) {
    const kinds = of('navigation').filter(v => v.request === start.request).map(v => v.kind)
    assert([[1, 2, 4], [1, 5], [1, 6], [1, 7], [1, 8]].some(seq => String(seq) === String(kinds)),
      'Late or duplicate navigation callback ' + JSON.stringify(kinds))
  }
  assert.deepEqual(nav(4).map(v => v.document), generations)
  assert.deepEqual(commits.map(v => v.generation), generations)
  assert(generations.every((n, i) => n > (generations[i - 1] ?? 1)))
  assert.deepEqual(of('tap').map(v => v.generation), [generations[0], generations[4], generations[4]])
  assert.deepEqual(of('stale').map(v => v.old), [generations[0]])
  assert.deepEqual(nav(3).map(v => v.document), [generations[4]])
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
  const expected = ['Next page', 'Next page', 'Next page', 'Next page', 'Next page', 'Submitted',
    'Missing', 'Recovered', 'Next page']
  for (let i = 0; i < expected.length; i++) assert(body[i].includes(expected[i]), 'No content for ' + expected[i])
  const load = nav(2).at(-1)
  assert(BigInt(of('ready').at(-1).timeNs) - BigInt(load.timeNs) > 1000000000n)
  assert.equal(requests[0].url, '/start')
  assert.equal(requests[1].url, home)
  assert.equal(requests.filter(v => v.url === '/start').length, 1)
  assert.equal(requests.filter(v => v.url === '/slow').length, 2)
  assert.equal(requests.filter(v => v.url === '/fail-once').length, 2)
  assert.equal(requests.filter(v => v.url === '/submit').length, 1)
  const form = requests.find(v => v.url === '/submit')
  assert.equal(form.method, 'POST')
  assert.equal(form.body, 'answer=42')
  assert(form.cookie.includes('session=visit'))
  assert(requests.slice(1).every(v => v.cookie.includes('session=visit') && !v.url.includes('#')))
  return { pages, generations, grants: of('grant').length, frameCount: frames.length, taps: of('tap').length,
    cancelled: nav(8).length, staleInputsRejected: of('stale').length, lateReplies: of('late')[0].count }
}
