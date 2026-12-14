import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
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

// The same fixture styles are enqueued on each public document. Pin their
// paths independently of the capture so a failed or missing file cannot
// disappear from both sides of a recording. Login uses the core's CSS.
const shared = ['wp-content/mu-plugins/field-notes/notes.css',
  'wp-content/themes/twentytwentyfive/assets/fonts/fira-code/FiraCode-VariableFont_wght.woff2']
const themeAssets = {
  classic:[...shared,'wp-includes/css/dist/block-library/style.min.css',
    'wp-content/themes/twentytwentyone/style.css',
    'wp-content/themes/twentytwentyone/assets/css/custom-color-overrides.css',
    'wp-content/themes/twentytwentyone/assets/css/print.css'],
  block:[...shared,'wp-includes/blocks/navigation/style.min.css',
    'wp-content/themes/twentytwentyfive/style.css',
    'wp-content/themes/twentytwentyfive/assets/fonts/manrope/Manrope-VariableFont_wght.woff2']
}
const documents = new Set(['home','post','search','post-redirect','first-login',
  'first-subscriber','logout','second-login','second-subscriber','reload'])
const positive = n => Number.isSafeInteger(n) && n>0

const readerScripts = new Map([
  ['wp-includes/js/jquery/jquery.min.js','Blocking'],
  ['wp-includes/js/jquery/jquery-migrate.min.js','Blocking'],
  ...['header','footer','async','deferred'].map(name=>[
    'wp-content/mu-plugins/field-notes/'+name+'.js',
    name==='async'?'Async':name==='deferred'?'Deferred':'Blocking'
  ]),
  ['wp-content/mu-plugins/field-notes/counter.mjs','Deferred']
])

function verifyExecutions(page,expected,label) {
  const scripts=page.traces.scripts
  assert(positive(page.request) && Array.isArray(scripts),'Missing script execution trace at '+label)
  let last=0
  const events=new Map()
  for (const row of scripts) {
    if (!expected.has(row.element)) continue
    assert(row.generation===page.realmGeneration && row.request===page.request &&
      row.queue===expected.get(row.element) && row.failure==null,'Mismatched script owner at '+label)
    assert(positive(row.sequence) && row.sequence>last,'Invalid script sequence at '+label)
    last=row.sequence
    if (!events.has(row.element)) events.set(row.element,[])
    events.get(row.element).push(row.event)
  }
  for (const element of expected.keys()) {
    assert(isDeepStrictEqual(events.get(element),['Prepared','Started','Finished']),
      'Required reader script did not finish at '+label)
  }
}

export function verifyDocumentAssets(frames,site,scripting=false) {
  const prefix = new URL(site.coreURL).pathname
  const theme = site.key.split('-')[0]
  assert(Object.hasOwn(themeAssets,theme),'Unknown WordPress theme')
  for (const {label,page} of frames) {
    // History restores and DOM-only updates do not start new resource loads.
    if (!documents.has(label)) continue
    const rows = page.traces?.resources
    assert(positive(page.realmGeneration) && Array.isArray(rows),'Missing document resources at '+label)
    // A ticket cannot turn into a different destination on failure. Keep
    // every row for a watched ticket, even those that claim a new type.
    const reader=scripting && !label.endsWith('-login')
    const code=new Map()
    const pinned=path=>reader && typeof path==='string' && path.startsWith(prefix) &&
      readerScripts.has(path.slice(prefix.length))
    const watched = new Set(rows.filter(r=>r.destination==='style' || r.destination==='font' ||
      pinned(r.address?.path)).map(r=>r.ticket))
    const tickets = new Map(), requests = new Map()
    let previous
    for (const row of rows) {
      if (!watched.has(row.ticket)) continue
      assert(positive(row.ticket) && positive(row.sequence) &&
        row.generation===page.realmGeneration,'Invalid resource identity at '+label)
      // Sequence numbers are document-wide. Unrelated loads can leave gaps.
      assert(previous===undefined || row.sequence>previous,'Invalid resource order at '+label)
      previous=row.sequence
      if (!tickets.has(row.ticket)) tickets.set(row.ticket,[])
      tickets.get(row.ticket).push(row)
    }
    const required = label.endsWith('-login') ? ['wp-admin/load-styles.php'] : themeAssets[theme]
    const applied = new Set()
    for (const ticket of tickets.values()) {
      const [first,request,response] = ticket
      assert(isDeepStrictEqual(ticket.map(r=>r.event),['Discovered','Requested','Received','Applied']),
        'Incomplete '+first.destination+' load at '+label)
      assert(first.request===null && positive(request.request) && response.status===200,
        'Invalid resource response at '+label)
      const address = first.address
      assert(address?.origin===site.origin && typeof address.path==='string' &&
        address.path.startsWith(prefix) && Array.isArray(address.query),'Invalid resource address at '+label)
      const identity=[first.destination,address]
      assert(!requests.has(request.request) || isDeepStrictEqual(requests.get(request.request),identity),
        'Conflicting request identity at '+label)
      requests.set(request.request,identity)
      for (const [i,row] of ticket.entries()) {
        assert(row.failure==null && (i===2 || row.status===undefined),'Contradictory resource outcome at '+label)
        assert(row.destination===first.destination && isDeepStrictEqual(row.address,address) &&
          (!i || row.request===request.request),
        'Inconsistent resource trace at '+label)
      }
      // This is the redacted URL shape of the pinned fixture. Never log
      // the full address or reconstruct private query values here.
      const path=address.path.slice(prefix.length)
      if (pinned(address.path)) {
        // Only the fixture's own script elements are required here. Imported
        // modules can legitimately reuse a preload without a second request.
        const kind=path.endsWith('.mjs')?'module':'script'
        assert(first.destination===kind && positive(first.element) &&
          ticket.every(row=>row.element===first.element),'Mismatched script ticket at '+label)
        assert(!code.has(first.element) && !applied.has(kind+' '+address.path),
          'Reused reader script identity at '+label)
        code.set(first.element,readerScripts.get(path))
      }
      if (required.includes(path) || pinned(address.path)) {
        const names=path.endsWith('.woff2')?[]:path==='wp-admin/load-styles.php'?
          ['c','dir','load[chunk_0]','ver']:['ver']
        assert(address.fragment==='' && isDeepStrictEqual(address.query,names),
          'Invalid required asset URL at '+label)
      }
      applied.add(first.destination+' '+address.path)
    }
    for (const path of required) {
      const type = path.endsWith('.woff2')?'font':'style'
      assert(applied.has(type+' '+prefix+path),'Missing required '+type+' at '+label)
    }
    if (reader) {
      assert(code.size===readerScripts.size,'Missing required reader script at '+label)
      verifyExecutions(page,code,label)
    }
  }
}

export function verifyWalk(observation,site,scripting) {
  const {frames,events} = observation
  assert.deepEqual(frames.map(f => f.label),labels[Number(scripting)])
  assert(!events.some(e => e.type === 'error'))
  events.forEach(checkNavigation)
  verifyTransitions(observation,site)
  verifyDocumentAssets(frames,site,scripting)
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

// Compare each action with a fresh web binding call on the same page. The
// gateway also checks paths, methods and session credentials independently.
// The fixture serves uncompressed responses, so the byte counts must agree.
export function verifyExchanges(frames,responses) {
  const actions = frames.filter(frame=>/-(rest|ajax)$/.test(frame.label))
  const requests = responses.filter(row=>row.session.rest || row.session.ajax)
  const positive = x=>Number.isSafeInteger(x) && x>0
  const fields = ['sequence','ticket','kind','phase','status','bytes','local']
  const marked = row=>row && fields.every(k=>Object.hasOwn(row,k)) && Object.keys(row).length===fields.length
  assert(actions.length===10 && requests.length===actions.length,'Missing permission exchange')
  let prior
  for (const [i,{label,page,origin}] of actions.entries()) {
    const rest = i%2===0
    const channel = rest?'rest':'ajax'
    const call = requests[i]
    const before = origin.exchange
    const after = page.exchange
    assert(label.endsWith('-'+channel) && positive(call.session[channel]) &&
      !Object.hasOwn(call.session,rest?'ajax':'rest'),'Mismatched permission channel')
    assert(marked(before) && marked(after),'Missing web request observations')
    if (rest) {
      // The fixture opens a fresh document before each REST/AJAX pair.
      // Neither the iframe nor resource loads use this page's fetch binding.
      assert(before.sequence===0 && before.ticket===0 && before.kind==='' && before.phase==='' &&
        before.status===0 && before.bytes===0 && before.local===false,'Expected a fresh request state')
    } else {
      assert(prior.realmGeneration===page.realmGeneration && prior.surface===page.surface &&
        fields.every(k=>before[k]===prior.exchange[k]),'Unobserved request between permission actions')
    }
    assert(positive(after.sequence) && after.sequence===before.sequence+1 &&
      positive(after.ticket) && after.ticket>before.ticket,'Expected exactly one new web request')
    assert(after.kind===(rest?'fetch-get':'xhr-post') && after.phase==='delivered' && after.local===false,
      'Expected delivery from the network to the current VM')
    assert(positive(after.bytes) && after.bytes===call.bytes && after.status===call.status,
      'Web delivery differs from the gateway response')
    prior = page
  }
}

export function verifyPair(pair,site,scripting,secrets) {
  const {live,replay} = pair
  checkSecrets(pair,secrets)
  for (const scope of [live,replay]) {
    verifyHTTP(scope,site,scripting)
    verifyWalk(scope.observation,site,scripting)
    if (scripting) verifyExchanges(scope.observation.frames,scope.responses)
  }
  return verifyRecording(live,replay,site.origin)
}
