import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { withWordPress } from '../../harness/services.mjs'
import { assets, files, pin, read, root, run, sha256, tls } from './assets.mjs'
import { exchange, withGateway } from './gateway.mjs'

export const cases = ['classic', 'block'].flatMap(type => Object.keys(pin.layouts).map(layout => type + '-' + layout))

function container(project) {
  assert.match(project, /^domport[0-9a-f]{16}$/)
  const id = run('docker', ['ps', '--no-trunc', '--quiet',
    '--filter', 'label=com.docker.compose.project=' + project,
    '--filter', 'label=com.docker.compose.service=site']).toString().trim()
  assert.match(id, /^[a-f0-9]{64}$/)
  return (args, input) => run('docker', ['exec', '-i', '-u', '33:33', id, ...args], input)
}

function bootstrap(project, config, resources) {
  const exec = container(project)
  const php = (script, args) => {
    const data = Buffer.from(JSON.stringify(args)).toString('base64')
    const source = read('bootstrap/' + script + '.php').toString().replace(/^<\?php/,
      "<?php\n" + "$fixtureConfig=json_decode(base64_decode('" + data + "'),true);$fixtureAction=$fixtureConfig['action']??null;")
    return exec(['php'], source).toString()
  }
  for (const [kind, archive] of Object.entries(resources.themes)) {
    const path = '/tmp/' + pin[kind].slug + '.zip'
    exec(['php', '-r', "file_put_contents('" + path + "', file_get_contents('php://stdin'));"], archive)
  }
  const plugin = Object.fromEntries(files(join(root, 'plugin')).map(name =>
    [name, read('plugin/' + name).toString('base64')]))
  php('install', { ...config, themes: [pin.classic, pin.block], coreSHA256: resources.coreSHA256, plugin })
  const cli = (action, extra) => php('site', { ...config, action, ...extra })
  cli('configure')
  return cli
}

export async function withSite(key, use, listenPort = 0) {
  assert.ok(cases.includes(key), 'Unknown site')
  const [type, layout] = key.split('-')
  const [homePath, corePath] = pin.layouts[layout]
  const seed = JSON.parse(read('seed.json'))
  assert.equal(seed.schema, pin.components.seedSchema)
  const resources = assets()
  return withWordPress(upstream => withGateway(upstream, async ({ origin, ca, pair }) => {
    const { host, port } = new URL(origin)
    const url = origin + homePath
    const coreURL = origin + corePath
    const config = { seed, homePath, corePath, host, port, theme: pin[type] }
    const cli = bootstrap(upstream.project, config, resources)
    let accountActive = false
    const reset = () => {
      assert.ok(!accountActive)
      const data = JSON.parse(cli('reset'))
      assert.equal(data.home, url)
      assert.equal(data.core, coreURL)
      assert.equal(data.readers, 0)
      assert.equal(data.receipts, 0)
      assert.equal(data.plugin, pin.components.fixturePlugin)
      assert.deepEqual(data.posts.map(row => row.slice(0, 3)), seed.posts.map(p => [p.slug, p.title, p.date]))
      return sha256(JSON.stringify(data.posts))
    }
    const contentHash = reset()
    const state = () => JSON.parse(cli('state'))
    const account = 'reader-' + randomBytes(8).toString('hex')
    async function withAccount(run) {
      assert.ok(!accountActive)
      accountActive = true
      const password = randomBytes(24).toString('hex')
      const id = Number(cli('create', { account, password }))
      assert.ok(Number.isSafeInteger(id) && id > 1)
      try {
        return await run({ id, username: account, password, expire: () => cli('expire', { account }) })
      } finally {
        cli('delete', { account })
        accountActive = false
      }
    }
    const fetch = async (path = url) => {
      const target = new URL(path, url)
      assert.equal(target.origin, origin, 'Private CA is scoped to this origin')
      const response = await exchange(target, ca)
      return { ...response, body: response.body.toString('utf8') }
    }
    const home = await fetch()
    assert.equal(home.status, 200, 'Failed to serve WordPress home')
    assert.ok(home.body.includes('id="field-notes"'), 'Missing wp_body_open output')
    const manifest = { key, layout, theme: config.theme, version: upstream.version, php: upstream.php,
      database: upstream.database, server: pin.server, db: pin.db, cli: pin.cli, tls,
      coreFiles: resources.coreFiles, coreSHA256: resources.coreSHA256, tarSHA256: pin.tarSHA256,
      lock: resources.lock, contentHash, caSHA256: sha256(ca), wrongCARejected: true }
    return use({ key, origin, url, coreURL, ca, port, manifest, state, reset, pair, fetch, withAccount })
  },listenPort), { memoryStorage: true })
}

export async function withAndroidOrigin(serial, ports, use) {
  assert.match(serial, /^emulator-\d+$/, 'Only an isolated emulator can use private fixtures')
  const mapped = []
  const reverse = args => run('adb', ['-s', serial, 'reverse', ...args])
  try {
    for (const port of new Set(ports.map(String))) {
      assert.match(port, /^[1-9]\d{3,4}$/)
      assert.ok(Number(port) <= 65535 && Number(port) >= 1024)
      const rule = 'tcp:' + port
      reverse(['--no-rebind', rule, rule])
      mapped.push(rule)
    }
    return await use()
  } finally {
    const failures = []
    for (const rule of mapped.reverse()) {
      try { reverse(['--remove', rule]) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'Could not remove temporary fixture reverse')
  }
}
