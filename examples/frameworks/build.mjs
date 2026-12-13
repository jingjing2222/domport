import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString as renderReact } from 'react-dom/server'
import { createSSRApp } from 'vue'
import { renderToString as renderVue } from 'vue/server-renderer'
import { Counter as ReactCounter } from './react.mjs'
import { Counter as VueCounter } from './vue.mjs'
import { bundle, digest } from '../web/bundle.mjs'
import { stableJSON } from '../../contracts/codegen/shared.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = file => readFileSync(join(here, file), 'utf8')
const sitePins = JSON.parse(read('../../contracts/matrix/sites.json')).web
export const names = ['react-client', 'react-hydrate', 'vue-client', 'vue-hydrate']
export const typedValue = 'preserved'

export function buildHTML(body, css) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Framework counter</title><style>' + css + '</style></head>' +
    '<body><main id="root">' + body + '</main><script type="module" src="./entry.mjs"></script></body></html>'
}

export async function build(directory) {
  const output = {}
  for (const dependency of ['vue','react','react-dom','esbuild']) {
    const pkg = JSON.parse(read('../../node_modules/' + dependency + '/package.json'))
    assert.equal(pkg.version, sitePins[dependency], 'Wrong dependency ' + dependency)
  }
  mkdirSync(directory, { recursive: true })
  const html = {
    react: renderReact(React.createElement(ReactCounter)),
    vue: await renderVue(createSSRApp(VueCounter)),
  }
  for (const framework of ['react','vue']) {
    const app = await bundle(join(here, framework + '.mjs'), {module:true})
    assert.deepEqual(app.requirements.features, [])
    assert(app.inputs.some(input => input.includes(framework === 'react' ? 'react-dom-client.production' : 'runtime-dom.esm-bundler')))
    const source = Buffer.from(app.code).toString('utf8')
    assert(!source.includes('__dp_'))
    const shared = { 'entry.mjs':read('entry.mjs'), 'app.mjs':source, 'action.mjs':read('action.mjs') }
    for (const mode of ['client','hydrate']) {
      const name = framework + '-' + mode
      const files = { 'index.html':buildHTML(mode === 'hydrate' ? html[framework] : '', read('style.css')), ...shared }
      const hashes = Object.fromEntries(Object.entries(files).map(([key, content]) => [key, digest(content)]))
      // Only the server gate controls when the deferred script is available.
      // The document itself selects the framework and mounting behavior.
      const fixture = { name, files, holdEntry: mode === 'hydrate' }
      const bytes = stableJSON(fixture)
      writeFileSync(join(directory, name + '.json'), bytes)
      output[name] = { ...fixture, framework, mode, hashes, digest:digest(bytes) }
    }
  }
  writeFileSync(join(directory, 'assets.json'), stableJSON(Object.fromEntries(
    names.map(name => [name,{ mode:output[name].mode, hashes:output[name].hashes, digest:output[name].digest }]))))
  return output
}

// The same route handler supplies W06 browser references and S08 URL fixtures.
// A harness may hold the module response while input is typed into the SSR DOM.
export function server(fixtures, observe, beforeModule = async () => {}) {
  return async (req, res) => {
    const [, name, resource = ''] = new URL(req.url, 'http://127.0.0.1/').pathname.split('/')
    const fixture = Object.hasOwn(fixtures, name) && fixtures[name]
    const path = resource || 'index.html'
    if (!fixture) return res.writeHead(404).end()
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'POST' && path === 'action') {
      let body = ''
      for await (const bytes of req) body += bytes
      observe({ name, method:'POST', path, body })
      res.setHeader('Content-Type', 'text/plain')
      return res.end(body)
    }
    if (req.method !== 'GET' || !Object.hasOwn(fixture.files, path)) return res.writeHead(404).end()
    observe({ name, method:'GET', path, sha256:fixture.hashes[path] })
    if (path === 'entry.mjs') await beforeModule(name)
    res.setHeader('Content-Type', path === 'index.html' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8')
    res.end(fixture.files[path])
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await build(process.argv[2])
  for (const [name, result] of Object.entries(results)) console.log(name, result.digest)
}
