import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withReferenceBrowsers } from '../../harness/services.mjs'
import { verifyPlain } from '../plain/reference.mjs'
import { fixtureLock,read,sha256 } from './assets.mjs'
import { development } from './development.mjs'
import { withSite } from './site.mjs'

async function live(site) {
  const {manifest}=site
  assert(manifest.wrongCARejected && manifest.coreFiles>1500)
  const seed=JSON.parse(read('seed.json'))
  const pair=await site.pair(async()=>{
    const page=await site.fetch()
    assert.equal(page.status,200)
    assert(page.body.includes('id="field-notes"'))
    const posts=await site.fetch('wp-json/wp/v2/posts?_fields=slug')
    assert.equal(posts.status,200)
    const slugs=JSON.parse(posts.body).map(post=>post.slug)
    assert.deepEqual(slugs,seed.posts.map(post=>post.slug))
    const privateNotes=await site.fetch('wp-json/field-notes/v1/notebook')
    assert.equal(privateNotes.status,401)
    assert.equal(JSON.parse(privateNotes.body).code,'rest_forbidden')
    return {slugs,guestStatus:privateNotes.status}
  })
  assert.deepEqual(pair.live,pair.replay)
  assert.equal(pair.live.responses.length,3)
  await site.withAccount(async()=>{
    assert.equal(site.state().readers,1)
  })
  assert.equal(site.state().readers,0)
  assert.equal(site.reset(),manifest.contentHash)
  return {manifest,pair}
}

await development('S06',async({platform,out})=>{
  const lock=fixtureLock()
  assert.deepEqual(lock,JSON.parse(read('lock.json')))
  execFileSync(process.execPath,['--test','tests/sites/wordpress/site.test.mjs'],{stdio:'inherit'})
  if(platform==='android') {
    // The Linux service host runs the PHP and database stack. No emulator
    // execution or desktop reference is claimed by this service check.
    return {service:'wordpress',site:await withSite('classic-root',live)}
  }
  const plain=await withReferenceBrowsers(async(browser,engine)=>{
    const {frame,...report}=await verifyPlain(browser)
    const path=engine+'-early.png'
    writeFileSync(join(out,path),frame,{flag:'wx'})
    return {...report,frame:{path,sha256:sha256(frame)},version:browser.version()}
  })
  assert.deepEqual(Object.keys(plain).sort(),['chromium','webkit'])
  return {service:'plain',plain,lock}
})
