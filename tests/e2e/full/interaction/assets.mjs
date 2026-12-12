import { buildSync } from 'esbuild'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../../../', import.meta.url))
export const source = file => readFileSync(join(root, file), 'utf8')
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const folder = fileURLToPath(new URL('.', import.meta.url))

function editor(controlled) {
  const result = buildSync({
    absWorkingDir: root, entryPoints: [join(folder, 'editor.js')], format: 'iife', target: 'es2022',
    platform: 'browser', bundle: true, write: false, minify: true, legalComments: 'inline',
    define: { CONTROLLED: String(controlled), 'process.env.NODE_ENV': '"production"' }
  })
  return result.outputFiles[0].text
}

export function fixtures() {
  const scroll = source('tests/scroll/assets/fixture.js') +
    '\nstats.contacts=[];let contact;nested.addEventListener("pointerdown",e=>contact=[e.clientY,e.offsetY,inner.scrollTop]);nested.addEventListener("click",()=>stats.contacts.push(contact))\n'
  return {
    scroll, plain: editor(false), react: editor(true),
    reader: source('tests/accessibility/assets/fixture.js'),
    feedback: source('examples/web/assets/extensions/app.js'),
    requirements: source('examples/web/assets/extensions/domport.requires.json')
  }
}

export function plan(sha, mode) {
  const scripts = fixtures()
  const nonce = randomBytes(16).toString('hex')
  return { format: 1, mode, sha, nonce, appId: 'dev.domport.interaction.r' + nonce,
    digest: sha256(JSON.stringify(scripts)), scripts }
}
