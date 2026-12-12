import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {withReferenceBrowsers} from '../harness/services.mjs'
import {withServer} from './server.mjs'

const observe=await readFile(new URL('./observation.js',import.meta.url),'utf8')

export async function reference(out, runtime) {
  const results=await withReferenceBrowsers(async (browser,name)=>withServer(async ({baseUrl,logs})=>{
    const context=await browser.newContext({ignoreHTTPSErrors:true})
    const page=await context.newPage()
    const trace=[]
    const record=async label=>trace.push([label,JSON.parse(await page.evaluate(observe))])
    try {
      // Replace the harness's initial about:blank so history starts at
      // the same first committed entry as a newly created native surface.
      await Promise.all([
        page.waitForURL(baseUrl+'/folder/home'),
        page.evaluate(url=>location.replace(url),baseUrl+'/start')
      ])
      assert.equal(page.url(),baseUrl+'/folder/home')
      await record('redirect')
      await page.locator('#fragment').click()
      await page.waitForURL(baseUrl+'/folder/home#marker')
      await record('fragment')
      await page.goBack()
      await page.waitForURL(baseUrl+'/folder/home')
      await record('fragment-back')
      await page.goForward()
      await page.waitForURL(baseUrl+'/folder/home#marker')
      await record('fragment-forward')
      await page.locator('#link').click()
      await page.waitForURL(baseUrl+'/folder/next')
      await record('relative-link')
      await page.goBack()
      await page.waitForURL(baseUrl+'/folder/home#marker')
      await record('document-back')
      await page.evaluate(()=>document.getElementById('form').addEventListener('submit',e=>e.preventDefault(),{once:true}))
      await page.locator('#submit').click()
      await record('cancelled-form')
      assert.equal(logs.filter(row=>row.url==='/submit').length,0)
      await page.locator('#submit').click()
      await page.waitForURL(baseUrl+'/submit')
      await record('post')
      const posts=logs.filter(row=>row.url==='/submit')
      assert.equal(posts.length,1)
      assert.equal(posts[0].method,'POST')
      assert.equal(posts[0].body,'answer=42')
      assert.match(posts[0].cookie,/(^|; )session=visit(;|$)/)
      assert.equal(trace.at(-1)[1].content,'Submitted')
      await page.goto(baseUrl+'/get-fragment')
      await page.evaluate(()=>{globalThis.beforeSubmission=true})
      await page.locator('#send').click()
      await page.waitForURL(url=>url.href===baseUrl+'/get-fragment?#result')
      assert.equal(await page.evaluate(()=>globalThis.beforeSubmission),undefined)
      const getForms=logs.filter(row=>row.url.startsWith('/get-fragment'))
      assert.deepEqual(getForms.map(row=>[row.method,row.url]),[
        ['GET','/get-fragment'],['GET','/get-fragment?']
      ])
      const result={version:browser.version(),trace,requests:logs}
      await writeFile(join(out,name+'.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
      return trace
    } finally {
      await context.close()
    }
  }))
  assert.deepEqual(results.webkit,results.chromium)
  if(runtime)assert.deepEqual(runtime,results.chromium)
  return results
}
