import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, fixtures } from '../../harness/evidence.mjs'

export const layouts = [['first',1,1],['updated',1,2],['reloaded',2,1]]
export const cases = [
  { name:'standard', filename:'render.js', width:300, changed:200, rgb:[0,0,255], method:'testStandard' },
  { name:'variant', filename:'variant.js', width:173, changed:241, rgb:[255,0,0], method:'testVariant' }
]
export const point = JSON.parse(readFileSync('contracts/fixtures/input.json'))
const variant = '6c041cda990a62f00b70a21822b7998004cee7a1048cc71559d21df58df6e153'
export function fixture(filename) {
  const data = readFileSync('contracts/fixtures/' + filename)
  assert.equal(digest(data), fixtures[filename], 'P00 fixture changed')
  return data
}
export function input(name) {
  if (name === 'standard') return fixture('render.js')
  assert.equal(name, 'variant')
  const bytes = readFileSync('platforms/ios/RuntimeTests/App/variant.js')
  assert.equal(digest(bytes),variant)
  assert.ok(bytes.equals(readFileSync('platforms/android/runtime/assets/variant.js')), 'Different variant scripts')
  return bytes
}
export const json = (file, value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
export function replaceOnce(file, before, after) {
  const source = readFileSync(file,'utf8')
  assert.equal(source.split(before).length,2,'Ambiguous transaction capture point')
  writeFileSync(file,source.replace(before,()=>after))
}
export function logged(file, command, args, cwd = process.cwd()) {
  const log = openSync(file,'wx')
  try {
    writeFileSync(log,JSON.stringify([command,...args]) + '\n')
    execFileSync(command,args,{cwd,stdio:['ignore',log,log],timeout:1_200_000})
  } catch (error) {
    console.error(readFileSync(file,'utf8').slice(-2400))
    throw error
  } finally { closeSync(log) }
}
export function probe(out, platform, id = '') {
  logged(join(out,'probe-build.log'),'bash',['tests/e2e/render/probe.sh',platform,out,id])
}
