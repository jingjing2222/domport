import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const runners = JSON.parse(readFileSync(join(root, 'contracts/matrix/runners.json')))
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
export const text = (tool, ...args) => exec(tool, ...args).toString().trim()
export const exec = (tool, ...args) => execFileSync(tool, args, {
  cwd: root, timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 << 20
})
export function logged(file, tool, args) {
  const fd = openSync(file, 'wx')
  try {
    execFileSync(tool, args, { cwd: root, timeout: 20 * 60 * 1000, stdio: ['ignore', fd, fd],
      env: { ...process.env, DOMPORT_FRAMEWORK_FIXTURES: '0' } })
  } catch {
    throw new Error('Failed ' + tool + '. See ' + file)
  } finally {
    closeSync(fd)
  }
}

export function readRows(bytes) {
  const rows = bytes.toString().split('\n')
  if (rows.pop() !== '') throw new Error('Incomplete native observation')
  return rows.map(row => JSON.parse(row))
}
