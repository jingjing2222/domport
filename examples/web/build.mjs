import { parseArgs } from 'node:util'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundle, digest } from './bundle.mjs'

const { values } = parseArgs({ options: { check: { type: 'boolean' }, deploy: { type: 'string' } } })
const here = dirname(fileURLToPath(import.meta.url))
const apps = [
  ['standard', await bundle(join(here, '../../contracts/fixtures/render.js'), { classic: true })],
  ['extensions', await bundle(join(here, 'extensions.ts'))],
]

async function emit(directory, file, bytes, check) {
  const path = join(directory, file)
  if (!check) {
    await mkdir(directory, { recursive: true })
    await writeFile(path, bytes)
  }
  if (!(await readFile(path)).equals(bytes)) throw new Error('Outdated output ' + path)
}

for (const [name, app] of apps) {
  const outputs = [['app.js', app.code], ['domport.requires.json', app.manifest]]
  for (const [file, bytes] of outputs) {
    await emit(join(here, 'assets', name), file, bytes, values.check)
    if (values.deploy) {
      for (const target of ['ios', 'android']) {
        await emit(join(values.deploy, target, name), file, bytes, false)
      }
    }
  }
  console.log(name, app.sha256, digest(app.manifest))
}
