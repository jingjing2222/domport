import assert from 'node:assert/strict'
import { open } from '../remote/surface.mjs'
import { visibleHomeLink } from './verify.mjs'

const available = (p,s) => !!p.nodes[s]?.native?.attached
const complete = (p,s) => p.complete && available(p,s)
const homeNodes = ['#field-notes','#recent-walks a','#find-walk button','#search-terms','#note',
  '#send-note button','#reader','#sign-in','#sign-out','#take-step','#steps','#rest','#ajax','#marker','#weather']
const content = (p,key) => p.nodes[key]?.text

async function documents(host,site) {
  const home = new URL(site.url).pathname
  const post = home+'ridge-path/'
  const detail = ['main','#read-details','#details','#search-terms','#find-walk button']
  const postAt = fragment => p => p.address.path === post && p.address.fragment === fragment && complete(p,'#details')
  await host.tap('#recent-walks a')
  const ridge = await host.read('post',detail,postAt(''),{traces:true})
  assert.match(content(ridge,'main'),/Kestrels followed the ridge\. 능선을 걷다\./)
  await host.tap('#read-details')
  const at = await host.read('fragment',detail,postAt('details'))
  assert.equal(content(at,'#details'),'The marked path crosses a low stone wall.')
  await host.back()
  await host.read('back-fragment',detail,postAt(''))
  await host.back()
  await host.read('back-home',homeNodes,p => p.address.path === home && complete(p,'#recent-walks a'))
  await host.forward()
  await host.read('forward-post',detail,postAt(''))
  await host.forward()
  await host.read('forward-fragment',detail,postAt('details'))
  await host.fill('#search-terms','Kestrels')
  await host.tap('#find-walk button')
  const search = await host.read('search',['main','#note','#send-note button'],p =>
    p.address.path === home && p.address.query.includes('s') && complete(p,'#note'),{traces:true})
  assert.match(content(search,'main'),/Ridge path/)
  assert.match(content(search,'main'),/Kestrels followed/)
  assert.doesNotMatch(content(search,'main'),/On the coast we counted/)
  await host.fill('#note','Ridge')
  await host.tap('#send-note button')
  const receipt = await host.read('post-redirect',['#receipt','#reader'],p =>
    p.address.path === home && p.address.query.includes('sent') && complete(p,'#receipt'),{traces:true})
  assert.equal(content(receipt,'#receipt'),'Note received')
}

async function counter(host) {
  for (let i=1;i<=3;i++) {
    await host.tap('#take-step')
    const state = await host.read('step-'+i,['#steps','#take-step'],p =>
      complete(p,'#steps') && content(p,'#steps') === String(i))
    assert.equal(content(state,'#steps'),String(i))
  }
}

export async function permissions(host,phase,inspect) {
  const expected = phase === 'member' ? 'Subscriber notes' : 'Sign in required'
  for (const channel of ['rest','ajax']) {
    const key = '#'+channel
    const label = phase+'-'+channel
    const result = key+'-result'
    let origin
    // All five sessions load a fresh output for each channel. Observe it
    // alongside the final native coordinates before dispatching any input.
    const tapped = await host.tap(key,undefined,{watch:[result],before(p) {
      const output = p.nodes[result]
      assert(Number.isSafeInteger(output?.id) && output.id>0)
      assert(output.text==='', 'Session output already populated before '+label)
      origin = {surface:p.surface,generation:p.generation,realm:p.realmGeneration,
        request:p.request,revision:p.revision,node:output.id,control:p.nodes[key].id,
        empty:output.text==='',eventCount:host.events.length,
        exchange:p.exchange}
    }})
    await host.read(label,[key,result,'#reader'],p => {
      const view = p.nodes[result]?.native
      const button = p.nodes[key]
      return p.generation===tapped.generation && button?.id===tapped.node &&
        p.surface===origin.surface && p.realmGeneration===origin.realm &&
        p.request===origin.request && p.revision>origin.revision &&
        button.native?.attached && button.native.visible && button.native.w>0 && button.native.h>0 &&
        complete(p,result) && content(p,result) === expected && view.w>0 && view.h>0
    },{reveal:result,origin,exchange:true,inspect:reply=>inspect?.(reply,label)})
  }
}

function navigation(inspect, label) {
  return {traces:true, inspect:reply=>inspect?.(reply,label)}
}

async function login(host,site,account,phase,inspect) {
  const path = new URL('wp-login.php',site.coreURL).pathname
  await host.tap('#sign-in')
  const page = await host.read(phase+'-login',['#user_login','#user_pass','#wp-submit'],p =>
    p.address.path === path && complete(p,'#wp-submit'),navigation(inspect,phase+'-login'))
  assert.equal(page.policy.grants,0)
  await host.fill('#user_login',account.username)
  await host.fill('#user_pass',account.password)
  await host.tap('#wp-submit',reply=>inspect?.(reply,phase+'-subscriber'))
  await host.read(phase+'-subscriber',homeNodes,p => complete(p,'#sign-out') &&
    content(p,'#reader') === 'Subscriber',navigation(inspect,phase+'-subscriber'))
}

async function sessions(host,site,account,mode,inspect) {
  await permissions(host,'visitor',inspect)
  await login(host,site,account,'first',inspect)
  await permissions(host,'member',inspect)
  await host.tap('#sign-out')
  await host.read('logout',homeNodes,p => complete(p,'#sign-in') && content(p,'#reader') === 'Visitor',navigation(inspect,'logout'))
  await permissions(host,'signed-out',inspect)
  await login(host,site,account,'second',inspect)
  if (mode === 'live') account.expire()
  await permissions(host,'expired',inspect)
  await host.open(site.url)
  await host.read('reload',homeNodes,p => complete(p,'#sign-in') && content(p,'#reader') === 'Visitor',navigation(inspect,'reload'))
  await permissions(host,'after-expiry',inspect)
}

export async function exercise({device,site,scripting,account,mode,record,save,inspect}) {
  const host = await open(device,site,scripting,record)
  try {
    // A mounted revision can precede the native layout traversal. Require
    // the verifier's unscrolled viewport evidence before taking the first frame.
    const initial = await host.read('home',homeNodes,p => p.complete && visibleHomeLink(p) &&
      (!scripting || (available(p,'#take-step') && !p.nodes['#take-step'].disabled)),{traces:true,inspect})
    assert.equal(initial.address.origin,site.origin)
    assert.equal(initial.address.path,new URL(site.url).pathname)
    assert.equal(content(initial,'#recent-walks a'),'Ridge path')
    assert.equal(initial.nodes['#recent-walks a'].link.path,new URL('ridge-path/',site.url).pathname)
    assert.equal(initial.nodes['#sign-in'].link.path,new URL('wp-login.php',site.coreURL).pathname)
    assert.equal(content(initial,'#reader'),'Visitor')
    assert.equal(content(initial,'#steps'),'0')
    assert(initial.accessibility.some(row => row.named))
    await save('initial',await host.screenshot())
    if (!scripting) {
      assert(initial.nodes['#take-step'].disabled)
      await documents(host,site)
    } else {
      await counter(host)
      await save('updated',await host.screenshot())
      await sessions(host,site,account,mode,inspect)
    }
    return {scripting,kind:device.kind,frames:host.frames,events:host.events}
  } finally { await host.close() }
}
