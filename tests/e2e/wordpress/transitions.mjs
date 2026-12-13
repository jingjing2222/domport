import assert from 'node:assert/strict'

const positive = n => Number.isSafeInteger(n) && n>0
const newDocuments = new Set(['post','back-home','forward-post','search','post-redirect',
  'first-login','second-login','first-subscriber','second-subscriber','logout','reload'])
const userAction = e => ['tap','activate','edit'].includes(e.type)

function attached(page,key) {
  const node = page.nodes[key]
  assert(node?.native?.attached && positive(node.id),'Missing native control '+key)
  return node
}

// Frames for REST and AJAX query only the response controls. Resolve the
// sign-in link from the most recent home snapshot of the same document.
function controls(frames,index,key) {
  const {generation} = frames[index-1].page
  for (let i=index-1;i>=0 && frames[i].page.generation===generation;i--) {
    const page = frames[i].page
    if (Object.hasOwn(page.nodes,key)) return attached(page,key)
  }
  assert.fail('No source for '+key)
}

function checkAction(frames,index,events) {
  const {eventCount,label} = frames[index]
  const previous = frames[index-1]
  const actions = events.slice(previous.eventCount,eventCount).filter(userAction)
  const generation = previous.page.generation
  let next = 0
  function take(node,edit) {
    const action = actions[next++]
    assert(action && (edit ? action.type==='edit' : action.type!=='edit'),'Missing native action for '+label)
    assert.equal(action.generation,generation,'Wrong action document for '+label)
    assert(positive(action.id))
    if (!edit && action.type==='tap' && node.tag==='a' && action.id!==node.id) {
      assert(positive(node.native.handle) && Array.isArray(action.path) &&
        action.path.every(positive) && action.path.indexOf(node.native.handle)>0,
        'Tapped text is outside the expected link for '+label)
    } else assert.equal(action.id,node.id,'Wrong native control for '+label)
  }
  const tap = key => take(controls(frames,index,key),false)
  function fill(key) {
    const node = controls(frames,index,key)
    // Login autofocus can finish after the first snapshot. A field which
    // already owns focus receives an edit without an extra activation.
    if (actions[next]?.type!=='edit') take(node,false)
    take(node,true)
  }
  if (label==='post') tap('#recent-walks a')
  else if (label==='fragment') tap('#read-details')
  else if (label==='search') { fill('#search-terms'); tap('#find-walk button') }
  else if (label==='post-redirect') { fill('#note'); tap('#send-note button') }
  else if (label.startsWith('step-')) tap('#take-step')
  else if (label.endsWith('-login')) tap('#sign-in')
  else if (label.endsWith('-subscriber')) { fill('#user_login'); fill('#user_pass'); tap('#wp-submit') }
  else if (label==='logout') tap('#sign-out')
  else if (/-(rest|ajax)$/.test(label)) return // verifyResponse checks the matching result and control.
  assert.equal(next,actions.length,'Unexpected native action for '+label)
}

function destination(frame,home,login) {
  const {page,label} = frame
  const post = ['post','fragment','back-fragment','forward-post','forward-fragment'].includes(label)
  const auth = label.endsWith('-login')
  const fragment = ['fragment','forward-fragment'].includes(label) ? 'details' : ''
  const query = auth ? ['redirect_to'] : label==='search' ? ['s'] : label==='post-redirect' ? ['sent'] : []
  assert.equal(page.address.path,post ? home+'ridge-path/' : auth ? login : home,label)
  assert.equal(page.address.fragment,fragment,label)
  assert.deepEqual(page.address.query,query,label)
  if (post) {
    assert.match(attached(page,'main').text,/Kestrels followed the ridge\. 능선을 걷다\./)
    assert.equal(attached(page,'#details').text,'The marked path crosses a low stone wall.')
  } else if (label==='search') {
    const result = attached(page,'main').text
    assert.match(result,/Ridge path/)
    assert.match(result,/Kestrels followed/)
    assert.doesNotMatch(result,/On the coast we counted/)
  } else if (label==='post-redirect') {
    assert.equal(attached(page,'#receipt').text,'Note received')
  } else if (auth) {
    for (const key of ['#user_login','#user_pass','#wp-submit']) attached(page,key)
  } else if (label.endsWith('-subscriber')) {
    assert.equal(attached(page,'#reader').text,'Subscriber')
    attached(page,'#sign-out')
  } else if (['home','back-home','logout','reload'].includes(label)) {
    assert.equal(attached(page,'#reader').text,'Visitor')
    attached(page,'#sign-in')
  }
}

// Rebuild the route and bind each edit and submission to its source
// generation. No typed values, cookie contents or query values are needed.
export function verifyTransitions({frames,events},site) {
  const home = new URL(site.url).pathname
  const login = new URL('wp-login.php',site.coreURL).pathname
  for (const [i,frame] of frames.entries()) {
    const {page,eventCount,label} = frame
    assert(positive(eventCount) && eventCount<=events.length)
    assert(positive(page.surface) && positive(page.generation) && positive(page.request))
    assert.equal(page.surface,frames[0].page.surface)
    assert.equal(page.realmGeneration,page.generation)
    destination(frame,home,login)
    if (i===0) {
      assert(!events.slice(0,eventCount).some(userAction))
      continue
    }
    const previous = frames[i-1]
    assert(eventCount>previous.eventCount,'No new events for '+label)
    if (newDocuments.has(label)) {
      assert(page.generation>previous.page.generation,'Reused document for '+label)
      assert(page.request>previous.page.request,'Reused request for '+label)
    } else {
      assert.equal(page.generation,previous.page.generation,label)
      assert.equal(page.request,previous.page.request,label)
    }
    checkAction(frames,i,events)
  }
  assert(!events.slice(frames.at(-1).eventCount).some(userAction))
}
