import assert from 'node:assert/strict'
import { digest } from '../../harness/evidence.mjs'

// PHP, REST, AJAX, form posts, login, redirects and any response with a
// cookie remain tied to the complete request and its exact session.
function publicFile(path) {
  const file = path.split('?')[0].replace(/^\/(?:wp|blog)\//,'/')
  return file === '/wp-content/mu-plugins/field-notes/forecast.html' ||
    /^\/wp-(?:content|includes)\/.*\.(?:m?js|css|woff2?|png|svg|jpe?g)$/.test(file)
}
const immutable = r => r.capture.shareable && r.method === 'GET' && !r.redirect && publicFile(r.path) &&
  !r.cookiePaths.length && !r.session.issued.length && !r.session.ajax && !r.session.rest &&
  (r.status === 200 || (r.status === 304 && r.bytes === 0 && r.capture.conditional))
const ordered = r => r.method !== 'GET' || !!r.redirect || r.session.rest || r.session.ajax ||
  /\/wp-login\.php(?:\?|$)/.test(r.path) || /^(?:text\/html|application\/json)/.test(r.type)

// Reuse is a delivery detail. All original response fields, including the
// request's exact credential label and conditional variant, remain bound.
function packet(row) {
  const {reused,...original} = row
  return original
}

function timeline(rows) {
  const groups = new Map()
  for (const {capture, session} of rows.filter(immutable)) {
    const {route,request} = capture
    if (!groups.has(route)) groups.set(route,[])
    const runs = groups.get(route)
    const previous = runs.at(-1)
    if (previous?.request === request) {
      assert.deepEqual(previous.sent,session.sent)
      previous.count++
    } else runs.push({request,sent:session.sent,count:1})
  }
  return groups
}

function localHits(frames,origin) {
  const hits = new Set()
  for (const {page} of frames) {
    for (const hit of page.localResponses) {
      if (hit.origin !== origin || !publicFile(hit.path)) continue
      hits.add([page.realmGeneration,hit.request].join('/'))
    }
  }
  return hits.size
}

// A route includes the private URL and is local to one visit. Inspect all
// live responses, including those skipped when a preload wins the race.
export function verifySharedRepresentations(rows) {
  const routes = new Map()
  for (const {capture,status,bytes,sha256,type} of rows) {
    const {route,shareable} = capture
    if (!routes.has(route)) routes.set(route,{shareable})
    const file = routes.get(route)
    assert.equal(file.shareable,shareable,'WordPress sharing policy changed within a route')
    if (!shareable) continue
    if (status === 200) {
      file.body ??= {bytes,sha256,type}
      assert.deepEqual(file.body,{bytes,sha256,type},'Shared WordPress representation changed')
    }
    if (status === 304 && type !== undefined) {
      file.cached ??= type
      assert.equal(file.cached,type,'WordPress validator changed content type')
    }
    if (file.body && file.cached !== undefined) {
      assert.equal(file.body.type,file.cached,'WordPress validator changed content type')
    }
  }
}

export function verifyRecording(live,replay,origin) {
  const originals = live.responses
  const copies = replay.responses
  const variants = new Map(), requesters = new Map()
  const originSHA256 = digest(origin)
  const mutableOrder = rows => rows.filter(r => !immutable(r) && ordered(r)).map(r=>r.capture.source)
  const report = { mutable:0, immutable:{ live:0, replay:0, omissions:0, repeats:0,
    localHits:[localHits(live.observation.frames,origin),localHits(replay.observation.frames,origin)],
    revalidated:[0,0], sessionRuns:0, skippedRequests:0, extraRequests:0 } }
  const counts = report.immutable
  assert.ok(originals.length)
  verifySharedRepresentations(originals)
  for (const [source,row] of originals.entries()) {
    const {route,request,variant,conditional} = row.capture
    assert.equal(row.reused,false)
    assert.equal(row.capture.source,source)
    assert.equal(row.capture.originSHA256,originSHA256)
    for (const n of [route,request,variant]) assert.ok(Number.isSafeInteger(n) && n > 0 && n <= originals.length)
    assert.equal(typeof conditional,'boolean')
    assert.equal(typeof row.capture.shareable,'boolean')
    if (row.status===304) assert.ok(conditional,'304 on a request without validators')
    const authority = [route,row.method,row.path,row.session.sent]
    if (requesters.has(request)) assert.deepEqual(requesters.get(request),authority)
    else requesters.set(request,authority)
    if (!variants.has(variant)) variants.set(variant,[])
    const records = variants.get(variant)
    if (records.length) {
      const prior = originals[records[0]].capture
      assert.equal(prior.route,route)
      assert.equal(prior.conditional,conditional)
      assert.equal(prior.request,request,'Validator variant changed credential context')
    }
    records.push(source)
    if (immutable(row)) {
      counts.live++
      if (row.status===304) counts.revalidated[0]++
    } else report.mutable++
  }
  const spent = new Set(), next = new Map()
  for (const row of copies) {
    const {source,route,request,variant} = row.capture
    assert.ok(Number.isSafeInteger(source) && source >= 0 && source < originals.length)
    const prior = originals[source]
    const group = variants.get(variant)
    assert.ok(group && group.length,'Unknown validator variant')
    assert.deepEqual(requesters.get(request),[route,row.method,row.path,row.session.sent],
      'Replay changed request session')
    assert.deepEqual(packet(row),packet(prior),'Replay changed captured response')
    const cursor = next.get(variant) ?? 0
    if (row.reused === true) {
      assert.ok(immutable(row) && cursor === group.length && source === group[0],
        'Only an exhausted immutable variant may repeat')
      assert.ok(group.every(i=>immutable(originals[i]) && originals[i].status===row.status &&
        originals[i].sha256===row.sha256))
      counts.repeats++
    } else {
      assert.equal(row.reused,false)
      assert.ok(!spent.has(source) && group[cursor]===source,'Duplicate or reordered captured response')
      spent.add(source)
      next.set(variant,cursor+1)
    }
    if (immutable(row)) {
      counts.replay++
      if (row.status===304) counts.revalidated[1]++
    }
  }
  for (const [index,row] of originals.entries()) {
    if (spent.has(index)) continue
    assert.ok(immutable(row),'A mutable request was omitted')
    counts.omissions++
  }
  assert.deepEqual(mutableOrder(copies),mutableOrder(originals),'Observable action order changed')
  const left = timeline(originals), right = timeline(copies)
  assert.equal(left.size,right.size)
  for (const [route,runs] of left) {
    const actual = right.get(route)
    assert.equal(actual?.length,runs.length,'Missing immutable session for route '+route)
    for (const [i,wanted] of runs.entries()) {
      const found = actual[i]
      assert.equal(found.request,wanted.request,'Immutable session order changed')
      assert.deepEqual(found.sent,wanted.sent)
      counts.skippedRequests += Math.max(0,wanted.count-found.count)
      counts.extraRequests += Math.max(0,found.count-wanted.count)
      counts.sessionRuns++
    }
  }
  assert.ok(counts.extraRequests <= counts.repeats && counts.skippedRequests <= counts.omissions,
    'Unaccounted cross-session substitution')
  assert.equal(counts.replay,counts.live-counts.omissions+counts.repeats)
  return report
}
