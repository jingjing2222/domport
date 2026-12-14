import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { wordpress: pin, tls } = JSON.parse(readFileSync(
  new URL('../../contracts/matrix/sites.json', import.meta.url)))

const steps = new Set(['cert', 'up', 'port', 'install', 'version', 'php', 'db', 'cli', 'down'])
const codes = new Set(['EACCES', 'ENOENT', 'ETIMEDOUT', 'ENOSPC', 'ENOMEM', 'ENOBUFS'])
const failures = new WeakMap()

// Only expose metadata attached here. Docker can echo environment variables,
// generated secrets or URLs in stderr, even on a failed setup command.
export function wordpressFailure(error) {
  return failures.get(error)
}

export function checkedOutput(step, result) {
  if (!result.error && result.status === 0) return result.stdout.trim()
  const details = { step: steps.has(step) ? step : 'unknown' }
  if (Number.isInteger(result.status)) details.exit = result.status
  const code = result.error?.code
  if (codes.has(code)) details.code = code
  const error = new Error('WordPress fixture command failed at ' + details.step)
  failures.set(error, Object.freeze(details))
  throw error
}

function invoke(step, program, args, options = {}) {
  let result
  try {
    result = spawnSync(program, args, { encoding: 'utf8', timeout: 180_000, ...options })
  } catch (error) {
    result = { error }
  }
  return checkedOutput(step, result)
}

// OpenSSL timestamps are whole seconds. Publish only once a client one second
// behind can use the full chain, with a second of validity ahead as well.
// The actual TLS clients must still verify the unchanged certificates.
export function publicationDelay(root, leaf, now) {
  const start = Math.max(root.validFromDate.getTime(), leaf.validFromDate.getTime())
  const end = Math.min(root.validToDate.getTime(), leaf.validToDate.getTime())
  assert(start <= now + 1000, 'Fresh origin certificate clock is over one second ahead')
  const publish = Math.max(now, start + 1000)
  assert(publish + 1000 < end, 'Expired or expiring private origin certificate')
  return publish - now
}

export function prepareOriginClock(ca, cert) {
  const root = new X509Certificate(ca)
  const leaf = new X509Certificate(cert)
  const wait = publicationDelay(root, leaf, Date.now())
  // This synchronous setup runs before listening or starting any measured
  // navigation. Wait at most once (<= 2 s), then reject clock drift.
  if (wait) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
  assert.equal(publicationDelay(root, leaf, Date.now()), 0, 'Origin clock moved during setup')
}

function certificates(directory) {
  const ssl = (...args) => invoke('cert', 'openssl', args, { cwd: directory })
  const req = ['req', '-newkey', 'rsa:2048', '-nodes']
  ssl(...req, '-x509', '-days', '1', '-subj', '/CN=Domport isolated test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'root.key', '-out', 'ca.pem')
  ssl(...req, '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'site.csr')
  writeFileSync(join(directory, 'site.ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n')
  ssl('x509', '-req', '-in', 'site.csr', '-CA', 'ca.pem', '-CAkey', 'root.key',
    '-CAcreateserial', '-days', '1', '-extfile', 'site.ext', '-out', 'server.pem')
  const ca = readFileSync(join(directory, 'ca.pem'))
  prepareOriginClock(ca, readFileSync(join(directory, 'server.pem')))
  return ca
}

function stack(memoryStorage) {
  const credentials = {
    WORDPRESS_DB_HOST: 'db', WORDPRESS_DB_NAME: 'domport', WORDPRESS_DB_USER: 'domport',
    WORDPRESS_DB_PASSWORD: randomBytes(24).toString('hex'),
    WORDPRESS_CONFIG_EXTRA: 'define("WP_HTTP_BLOCK_EXTERNAL", true); define("DISABLE_WP_CRON", true);'
  }
  const content = { environment: credentials, volumes: ['site:/var/www/html'], networks: ['data'] }
  return {
    networks: { data: { internal: true }, front: {} },
    // The Linux Docker daemon mounts the shared site once, across both the
    // server and CLI. A new project owns every mount. Removing it destroys the
    // data. No host paths, global Docker settings or unrelated volumes change.
    volumes: { site: memoryStorage ? {
      driver: 'local', driver_opts: { type: 'tmpfs', device: 'tmpfs', o: 'size=256m,uid=33,gid=33,mode=0755' }
    } : {} },
    services: {
      db: {
        image: pin.db, networks: ['data'],
        ...(memoryStorage && { tmpfs: ['/var/lib/mysql:rw,size=512m'] }),
        environment: { MARIADB_DATABASE: 'domport', MARIADB_USER: 'domport',
          MARIADB_PASSWORD: credentials.WORDPRESS_DB_PASSWORD,
          MARIADB_ROOT_PASSWORD: randomBytes(24).toString('hex') },
        healthcheck: { test: ['CMD', 'healthcheck.sh', '--connect', '--innodb_initialized'],
          interval: '2s', timeout: '5s', retries: 40 }
      },
      site: {
        ...(memoryStorage && { tmpfs: ['/tmp:rw,size=64m,mode=1777'] }),
        image: pin.server, ...content, depends_on: { db: { condition: 'service_healthy' } },
        healthcheck: { test: ['CMD', 'php', '-r', 'exit(is_file("wp-config.php") ? 0 : 1);'],
          interval: '2s', timeout: '5s', retries: 40 }
      },
      cli: { image: pin.cli, ...content, profiles: ['tools'], user: '33:33' },
      proxy: {
        image: tls.proxy, networks: ['data', 'front'], depends_on: ['site'],
        ports: ['127.0.0.1::443'],
        volumes: ['./site.conf:/etc/nginx/conf.d/default.conf:ro',
          './server.key:/etc/nginx/server.key:ro', './server.pem:/etc/nginx/server.pem:ro']
      }
    }
  }
}

function request(url, ca) {
  return new Promise((resolve, reject) => {
    const req = get(url, { ca, agent: false, timeout: 15_000 }, response => {
      const chunks = []
      response.on('data', bytes => chunks.push(bytes))
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }))
    })
    req.on('timeout', () => req.destroy(new Error('Timed out fetching private WordPress fixture')))
    req.on('error', reject)
  })
}

/** A short-lived HTTPS installation for a harness check or a controlled S06 run.
 * Keep cookies, CA keys, generated credentials and raw Docker output out of artifacts.
 */
export async function withWordPress(use, { memoryStorage = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'domport-wp-'))
  const project = 'domport' + randomBytes(8).toString('hex')
  const compose = (step, args, input) => invoke(step, 'docker',
    ['compose', '--project-name', project, '--file', join(dir, 'site.json'), ...args], { input })
  let started = false, primary
  try {
    const ca = certificates(dir)
    writeFileSync(join(dir, 'site.conf'), [
      'server { listen 443 ssl; server_name localhost;',
      'ssl_certificate /etc/nginx/server.pem; ssl_certificate_key /etc/nginx/server.key;',
      'ssl_protocols ' + tls.protocols.join(' ') + ';',
      'location / { proxy_pass http://site:80; proxy_set_header Host $http_host;',
      'proxy_set_header X-Forwarded-Proto https; proxy_redirect off; } }'
    ].join('\n'))
    writeFileSync(join(dir, 'site.json'), JSON.stringify(stack(memoryStorage)), { mode: 0o600 })
    started = true
    compose('up', ['up', '--wait', '--wait-timeout', '120', '--detach'])
    const address = compose('port', ['port', 'proxy', '443'])
    assert.match(address, /^127\.0\.0\.1:\d+$/)
    const url = 'https://' + address + '/'
    const cli = (step, args, input) => compose(step, ['run', '-T', '--rm', '--no-deps', 'cli', 'wp', ...args], input)
    cli('install', ['core', 'install', '--url=' + url, '--title=Domport test site', '--admin_user=fixture',
      '--admin_email=fixture@example.invalid', '--skip-email', '--prompt=admin_password'],
    randomBytes(24).toString('hex') + '\n')
    const version = cli('version', ['core', 'version'])
    const php = compose('php', ['exec', '-T', 'site', 'php', '-r', 'echo PHP_VERSION;'])
    const database = compose('db', ['exec', '-T', 'db', 'mariadb', '--version'])
    assert.equal(version, pin.version)
    assert.equal(php, pin.php)
    assert.ok(database.includes(pin.db.split(':')[1].split('@')[0]), 'Database version mismatch')
    const origin = new URL(url).origin
    const fetch = path => {
      const target = new URL(path, url)
      assert.equal(target.origin, origin, 'The fixture CA is scoped to its local origin')
      return request(target, ca)
    }
    return await use({ url, ca, fetch, wp: (...args) => cli('cli', args), version, php, database, project })
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      try {
        if (started) compose('down', ['down', '--timeout', '5', '--volumes', '--remove-orphans'])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    } catch (cleanup) {
      if (!(primary instanceof Error)) throw cleanup
      failures.set(primary, Object.freeze({ ...failures.get(primary),
        cleanup: failures.get(cleanup) ?? { step: 'cleanup' } }))
    }
  }
}
