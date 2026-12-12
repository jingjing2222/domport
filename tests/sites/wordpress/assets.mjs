import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('./', import.meta.url))
export const read = name => readFileSync(join(root, name))
export const matrix = name => JSON.parse(read('../../../contracts/matrix/' + name + '.json'))
export const { wordpress: pin, tls } = matrix('sites')
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const files = directory => readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).slice(directory.length + 1)).sort()

// Never emit subprocess input, arguments, logs or database diagnostics. Commands
// can handle generated credentials and WordPress may echo configuration on error.
export function run(cmd, args, input, cwd = root) {
  const result = spawnSync(cmd, args, { input, cwd, timeout: 160_000, maxBuffer: 16 * 1024 ** 2 })
  if (result.status !== 0) throw new Error(cmd + ' failed: ' + (result.error?.code ?? result.status))
  return result.stdout
}

export function fixtureLock() {
  const entries = ['seed.json', 'site.mjs', 'gateway.mjs', 'assets.mjs', '../plain/site.mjs',
    '../../harness/wordpress.mjs', '../../../contracts/matrix/sites.json',
    '../../../contracts/matrix/browsers.json', '../../../contracts/matrix/runners.json']
  for (const dir of ['bootstrap', 'plugin']) {
    entries.push(...files(join(root, dir)).map(path => dir + '/' + path))
  }
  return Object.fromEntries(entries.sort().map(path => [path, sha256(read(path))]))
}

function download(url, digest) {
  const cache = process.env.DOMPORT_SITE_CACHE ??
    (process.env.RUN ? join(process.env.RUN, 'build/s06-assets') : join(tmpdir(), 'domport-wp-' + process.getuid()))
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  const path = join(cache, digest)
  if (!existsSync(path)) {
    const dir = mkdtempSync(join(cache, 'download-'))
    try {
      const temp = join(dir, 'archive')
      run('curl', ['--silent', '--show-error', '--fail', '--proto', '=https', '--proto-redir', '=https',
        '--location', '--max-time', '120', '--retry', '2', '-o', temp, url])
      assert.equal(sha256(readFileSync(temp)), digest, 'Archive digest mismatch')
      renameSync(temp, path)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  assert.equal(sha256(readFileSync(path)), digest, 'Corrupt artifact cache')
  return path
}

let cached
export function assets() {
  const lock = fixtureLock()
  assert.deepEqual(lock, JSON.parse(read('lock.json')), 'Changed inputs. Review them and update the fixture lock.')
  if (cached) return cached
  const themes = {}
  for (const key of ['classic', 'block']) {
    const { slug, version, sha256: digest } = pin[key]
    themes[key] = readFileSync(download('https://downloads.wordpress.org/theme/' + slug + '.' + version + '.zip', digest))
  }
  const tar = download('https://wordpress.org/wordpress-' + pin.version + '.tar.gz', pin.tarSHA256)
  const dir = mkdtempSync(join(tmpdir(), 'domport-core-'))
  try {
    run('tar', ['-xzf', tar, '-C', dir, 'wordpress/wp-admin', 'wordpress/wp-includes'])
    const core = join(dir, 'wordpress')
    const manifest = files(core).map(path => [path, sha256(readFileSync(join(core, path)))])
    assert.ok(manifest.length > 1500)
    cached = { themes, lock, coreSHA256: sha256(JSON.stringify(manifest)), coreFiles: manifest.length }
    return cached
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--write-lock') {
  writeFileSync(join(root, 'lock.json'), JSON.stringify(fixtureLock(), null, 2) + '\n')
}
