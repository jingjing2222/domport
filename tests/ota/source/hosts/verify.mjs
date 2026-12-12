import assert from 'node:assert/strict'

export function verify(trace, site, platform) {
  const of = type => trace.filter(row => row.type === type)
  const nav = kind => of('navigation').filter(row => row.kind === kind)
  const field = (type, key) => of(type).map(row => row[key])
  assert.deepEqual(of('error'), [])
  assert.deepEqual(field('closed','status'), [0])
  assert.equal(trace.at(-1).type,'closed')
  assert.deepEqual(field('duplicate','app'), ['catalog','reader'])
  assert.equal(of('missing').length, 1)
  assert.deepEqual(field('entry','page'), [1,2,3,4])
  assert.deepEqual(field('navigation','kind'), [1,2,4, 9,1,2,4, 1,2,4, 1,2,4])
  assert.deepEqual(field('acquiring','preserved'), [true])
  assert.equal(of('acquiring')[0].generation, nav(2)[0].generation)
  const commits = nav(2)
  const generations = commits.map(row => row.document)
  assert(generations.every((n,i) => Number.isSafeInteger(n) && n > (generations[i-1] ?? 0)))
  const urls = ['https://catalog.test/app/index.html',site.url,site.url,site.url]
  assert.deepEqual(commits.map(row => row.url), urls)
  assert.deepEqual(commits.map(row => row.http), [200,200,200,200])
  assert.deepEqual(commits.map(row => row.generation), generations)
  assert.deepEqual(nav(4).map(row => row.document), generations)
  assert.deepEqual(nav(4).map(row => row.url), urls)
  const requests = commits.map(row => row.request)
  assert.equal(new Set(requests).size,4)
  assert.deepEqual(nav(1).map(row => row.request),requests)
  assert.deepEqual(nav(4).map(row => row.request),requests)
  assert.equal(nav(9)[0].request,requests[1])
  for (const type of ['frame','mount','tap']) assert.deepEqual(field(type,'generation'), generations)
  const native = of('native')
  assert.deepEqual(native.map(row=>row.generation),generations.slice(1,3))
  for (const [index,row] of native.entries()) {
    assert.equal(row.main,true)
    assert.equal(row.document,row.generation)
    const tap = of('tap')[index+1]
    const edited = of('ready')[2*(index+1)+1]
    assert(trace.indexOf(tap)<trace.indexOf(row) && trace.indexOf(row)<trace.indexOf(edited))
    if (platform==='ios') {
      assert.equal(row.api,'UISelectionFeedbackGenerator.selectionChanged')
      assert(Number.isSafeInteger(row.request) && row.request>0)
    } else {
      assert.equal(row.api,'View.performHapticFeedback')
      assert(row.invoked && row.performed && row.outcome==='ok')
    }
  }
  const widths = [300,180,180,240]
  assert.deepEqual(field('width','width'), widths.flatMap(w => [w,w-50]))
  assert.deepEqual(field('width','read'), widths.flatMap(() => [1,2]))
  for (const type of ['ready','width']) {
    assert.deepEqual(field(type,'generation'), generations.flatMap(n => [n,n]))
  }
  for (const [i, frame] of of('frame').entries()) {
    const tap = of('tap')[i], mount = of('mount')[i]
    const [shown,edited] = of('ready').slice(i*2,i*2+2)
    assert(BigInt(frame.clock) > BigInt(mount.clock))
    assert(mount.revision > 0 && frame.revision >= mount.revision)
    assert(shown.revision >= frame.revision && edited.revision > shown.revision)
    assert(tap.id > 1 && tap.same && edited.same && !shown.same)
    assert(trace.indexOf(shown) < trace.indexOf(tap) && trace.indexOf(tap) < trace.indexOf(edited))
    for (const [j, item] of [shown,edited].entries()) {
      assert.equal(item.phase, (j ? 'edited' : 'shown') + (i+1))
      assert(item.scale > 0 && item.x >= 0 && item.y > 0)
      assert.equal(item.class, platform === 'ios' ? 'OverflowBox' : 'dev.domport.NativeBox')
      assert(Math.abs(item.w - (widths[i]-50*j) * item.scale) <= 1)
      assert(Math.abs(item.h - 48 * item.scale) <= 1)
    }
  }
  for (const row of site.requests) {
    assert.equal(row.method,'GET')
    assert.equal(row.status,200)
    assert(!row.cookies && !row.authenticated)
  }
  assert.deepEqual(site.requests.map(row => row.kind), ['reader','reader','web','web','web'])
  assert.deepEqual(site.requests.slice(0,2).map(row => row.url), [site.channel, site.package])
  assert.deepEqual(site.requests.slice(2).map(row => row.url).sort(), ['/app/card.css','/app/card.js','/app/index.html'])
  return {generations, urls, widths, bundled:site.bundled, acquired:site.acquired, downloads:nav(9).length,
    taps:of('tap').length, frameCount:of('frame').length, edits:of('ready').filter(item => item.same).length}
}
