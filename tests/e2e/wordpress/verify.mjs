import assert from 'node:assert/strict'
import { verifyTransitions } from './transitions.mjs'
import { checkNavigation } from '../remote/surface.mjs'
import { verifyRecording } from './recordings.mjs'
import { checkSecrets } from '../../sites/wordpress/verify.mjs'

export const labels = [
  ['home','post','fragment','back-fragment','back-home','forward-post','forward-fragment','search','post-redirect'],
  ['home','step-1','step-2','step-3','visitor-rest','visitor-ajax','first-login','first-subscriber',
    'member-rest','member-ajax','logout','signed-out-rest','signed-out-ajax','second-login','second-subscriber',
    'expired-rest','expired-ajax','reload','after-expiry-rest','after-expiry-ajax']
]

export function verifyHTTP(scope,site,scripting) {
  const home = new URL(site.url).pathname
  const core = new URL(site.coreURL).pathname
  const r = scope.responses
  assert(r.some(e => e.schedule.length>1))
  for (const e of r) {
    assert.match(e.sha256,/^[a-f0-9]{64}$/)
    assert.match(e.headersSHA256,/^[a-f0-9]{64}$/)
    let end = 0
    e.schedule.forEach(({offset,size,atMs},i) => {
      assert.equal(offset,end)
      assert.equal(atMs,2*i)
      end += size
    })
    assert.equal(end,e.bytes)
    const path = e.path.split('?')[0]
    if (/\/wp-(includes|admin|content)\//.test(path)) assert(path.startsWith(core+'wp-'))
    if (path.includes('/wp-json/')) assert(path.startsWith(home+'wp-json/'))
    assert(!path.includes('/blog/blog/') && !path.includes('/wp/wp/'))
  }
  assert(r.some(e => e.path === home && e.status === 200))
  if (!scripting) {
    for (const path of [home+'ridge-path/',home+'?s',home+'?sent']) {
      assert(r.some(e => e.path === path && e.status === 200))
    }
    assert.deepEqual(r.filter(e => e.method === 'POST').map(e => [e.path,e.status,e.redirect]),
      [[core+'wp-admin/admin-post.php',303,home+'?sent']])
    return
  }
  const login = r.filter(e => e.method === 'POST' && e.path === core+'wp-login.php')
  assert.equal(login.length,2)
  const cookies = login.map(e => {
    assert.equal(e.status,302)
    assert.equal(e.redirect,home)
    assert(e.session.issued.length > 0)
    const id = e.session.issued[0].id
    assert(Number.isSafeInteger(id) && id>0)
    assert.deepEqual([...new Set(e.session.issued.map(c=>c.path))].sort(),[...new Set([home,core])].sort())
    assert(e.session.issued.every(c => c.secure && c.httpOnly && c.id === id))
    return id
  })
  assert.notEqual(cookies[0],cookies[1])
  for (const channel of ['rest','ajax']) {
    const calls = r.filter(e => e.session[channel])
    const rest = channel === 'rest'
    assert.deepEqual(calls.map(e => e.status),rest?[401,200,401,403,401]:[403,200,403,403,403])
    assert(calls.every(e => e.method === (rest?'GET':'POST') && e.path ===
      (rest?home+'wp-json/field-notes/v1/notebook':core+'wp-admin/admin-ajax.php')))
    // In split installations /wp-admin is below both cookie paths. The
    // browser must send both same-valued cookies there and just one to REST.
    const matching = id => Array(!rest && home!==core ? 2 : 1).fill(id)
    assert.deepEqual(calls.map(e => e.session.sent),[[],matching(cookies[0]),[],matching(cookies[1]),matching(cookies[1])])
    const nonces = calls.map(e => e.session[channel])
    assert.equal(nonces[0],nonces[2])
    assert.equal(new Set(nonces).size,4)
  }
}

export function visibleHomeLink(page) {
  const view = page.nodes['#recent-walks a']?.native
  return view?.attached === true && view.visible === true && view.w>0 && view.h>0
}

// A subscriber page stays on screen just after the server expires its
// session. Even then the next tap must show the guest response.
export function verifyResponse(previous,frame,events) {
  const {label,page,eventCount} = frame
  const start = previous.eventCount
  assert(labels[1].includes(label) && /-(rest|ajax)$/.test(label))
  assert(Number.isSafeInteger(start) && start>=0)
  assert(Number.isSafeInteger(eventCount) && eventCount>start && eventCount<=events.length)
  for (const value of [page.surface,page.generation,page.revision,previous.page.revision]) {
    assert(Number.isSafeInteger(value) && value>0)
  }
  assert.equal(page.surface,previous.page.surface)
  assert.equal(page.generation,previous.page.generation)
  assert(page.revision>previous.page.revision,'No new session result was mounted')
  const key = label.endsWith('-rest') ? '#rest' : '#ajax'
  const control = page.nodes[key]
  const answer = page.nodes[key+'-result']
  const {origin} = frame
  assert(origin?.empty===true,'Missing empty pre-action output at '+label)
  for (const value of [origin.revision,origin.node,origin.realm,origin.request]) {
    assert(Number.isSafeInteger(value) && value>0)
  }
  assert.equal(origin.surface,page.surface)
  assert.equal(origin.generation,page.generation)
  assert.equal(origin.realm,page.realmGeneration)
  assert.equal(origin.request,page.request)
  assert.equal(origin.control,control?.id)
  assert.equal(origin.node,answer?.id)
  assert.notEqual(origin.control,origin.node,'Control and response share an identity')
  assert(origin.revision>=previous.page.revision && origin.revision<page.revision)
  assert(Number.isSafeInteger(origin.eventCount) && origin.eventCount>=start && origin.eventCount<eventCount)
  for (const view of [control?.native,answer?.native]) {
    assert(view?.attached===true && view.visible===true && view.w>0 && view.h>0,
      'Expected a visible button and answer at '+label)
  }
  const actions = events.slice(start,eventCount).filter(e=>e.type==='activate' || e.type==='tap')
  assert.equal(actions.length,1,'Expected one native session action at '+label)
  assert(events.indexOf(actions[0],start)>=origin.eventCount,'Action predates the empty output')
  assert.equal(actions[0].generation,page.generation)
  assert(Number.isSafeInteger(control.id) && control.id>0)
  assert.equal(actions[0].id,control.id)
  const member = label.startsWith('member-')
  const expired = label.startsWith('expired-')
  assert.equal(page.nodes['#reader'].text,member || expired ? 'Subscriber' : 'Visitor')
  assert.equal(answer.text,member ? 'Subscriber notes' : 'Sign in required')
}

export function verifyWalk(observation,site,scripting) {
  const {frames,events} = observation
  assert.deepEqual(frames.map(f => f.label),labels[Number(scripting)])
  assert(!events.some(e => e.type === 'error'))
  events.forEach(checkNavigation)
  verifyTransitions(observation,site)
  for (const f of frames) {
    const p = f.page
    assert.equal(p.address.origin,site.origin)
    assert.equal(p.webViews,0)
    assert.deepEqual(p.policy,{realm:'Web',grants:0,installed:false,dispatched:0})
    assert(p.complete && p.viewCount>1 && f.created>0 && p.accessibility.some(e => e.named))
    assert(events.slice(0,f.eventCount).some(e => e.type==='present' && e.generation===p.generation))
  }
  const initial = frames[0].page
  const n = initial.nodes
  assert.match(n['#field-notes'].text,/All walks Ridge path Coast path/)
  assert(visibleHomeLink(initial),'Initial Ridge link is not visible in the native viewport')
  assert.deepEqual(n['#marker'].image,[80,80])
  assert.equal(n['#weather'].frame.text,'Clear skies')
  const {scripts,resources,lifecycle} = initial.traces
  for (const name of ['Loading','Interactive','DomContentLoaded','Complete','Load']) {
    assert.equal(lifecycle.filter(e => e.event === name).length,1)
  }
  const applied = resources.filter(e => e.event === 'Applied')
  for (const name of ['notes.css','marker.png','forecast.html',...(scripting?
    ['jquery.min.js','header.js','footer.js','async.js','deferred.js','counter.mjs','index.min.js']:[])]) {
    assert(applied.some(e => e.address.path.endsWith('/'+name)),'Missing '+name)
  }
  assert(applied.some(e => e.destination === 'font'))
  if (!scripting) {
    assert.equal(scripts.length,0)
    return
  }
  for (const queue of ['Async','Blocking','Deferred']) {
    assert(scripts.some(e => e.queue===queue && e.event==='Finished'),'Missing '+queue)
  }
  for (const [index,frame] of frames.entries()) {
    if (/-(rest|ajax)$/.test(frame.label)) verifyResponse(frames[index-1],frame,events)
  }
  const count = frames.slice(0,4)
  assert.deepEqual(count.map(f=>f.page.nodes['#steps'].text),['0','1','2','3'])
  assert(count.every(f => f.page.nodes['#take-step'].native.handle === n['#take-step'].native.handle))
  const presses = events.slice(0,count.at(-1).eventCount)
    .filter(e => ['activate','tap'].includes(e.type) && e.id === n['#take-step'].id)
  assert.equal(presses.length,3,'Expected one native activation per step')
}

export function verifyPair(pair,site,scripting,secrets) {
  const {live,replay} = pair
  checkSecrets(pair,secrets)
  for (const scope of [live,replay]) {
    verifyHTTP(scope,site,scripting)
    verifyWalk(scope.observation,site,scripting)
  }
  return verifyRecording(live,replay,site.origin)
}
