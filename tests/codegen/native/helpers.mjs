import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../../', import.meta.url))
export const contents = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
export const fixture = (name = 'round-trip') => {
  const path = 'tests/codegen/native/fixtures/' + name + '.domport.ts'
  return { path, source: contents(path), packageName: '@domport/fixtures', entry: './' + name }
}
