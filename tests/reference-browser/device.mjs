import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { matrix } from '../sites/wordpress/assets.mjs'

const execute = promisify(execFile)
export const root = fileURLToPath(new URL('./', import.meta.url))
export const pins = matrix('runners')
export async function command(cmd, args, options = {}) {
  const result = await execute(cmd, args, { cwd: root, encoding: 'buffer',
    timeout: 90_000, maxBuffer: 24 * 1024 ** 2, ...options })
  return options.binary ? result.stdout : result.stdout.toString().trim()
}

export async function withBuild(use) {
  const dir = mkdtempSync(join(tmpdir(), 'domport-order-'))
  const packageId = 'dev.domport.orderprobe.r' + randomBytes(6).toString('hex')
  try {
    return await use({ dir, packageId })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function check(url, server) {
  assert.equal(new URL(url).origin, server.base)
  assert.match(new URL(url).pathname, /^\/case\/[a-f0-9]{24}\/(?:index|stage)\.html$/)
}
