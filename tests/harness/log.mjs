import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { digest, fixtures } from './evidence.mjs'

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
export function save(file, data) {
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}
export class Blocked extends Error {}
export const scrub = line => String(line)
  .replace(/\b(authorization|proxy-authorization|set-cookie|cookie|x-wp-nonce)\s*:[^\r\n]*/ig, '$1: [redacted]')
  .replace(/\b(password|token|secret|nonce|api_key)(\s*[=:]\s*)[^\s&]+/ig, '$1$2[redacted]')
  .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/ig, '$1[redacted]@')

function command(argv, write, options = {}) {
  return new Promise((resolve, reject) => {
    write('$ ' + argv.join(' ') + '\n')
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ['ignore', 'pipe', 'pipe'],
      timeout: options.timeout ?? 30 * 60 * 1000
    })
    for (const stream of [child.stdout, child.stderr]) {
      let tail = ''
      stream.setEncoding('utf8')
      stream.on('data', part => {
        const lines = (tail + part).split('\n')
        tail = lines.pop()
        for (const line of lines) write(line + '\n')
      })
      stream.on('end', () => { if (tail) write(tail + '\n') })
    }
    child.on('error', error => reject(error.code === 'ENOENT'
      ? new Blocked('Missing command ' + argv[0]) : error))
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(Object.assign(new Error(argv[0] + ' stopped with ' + (signal ?? code)), { exit: code }))
    })
  })
}

export class Recorder {
  constructor(context) {
    this.out = context.out
    mkdirSync(dirname(this.out), { recursive: true })
    mkdirSync(this.out, { mode: 0o700 })
    this.summary = {
      ...context, out: undefined, format: 1,
      runner: process.env.RUNNER ?? [process.platform, process.arch].join('-'),
      bundleSha256: digest(readFileSync('contracts/fixtures/render.js')), input: 'contracts/fixtures/render.js',
      invocation: process.argv.slice(1).map(scrub), started: new Date().toISOString(),
      status: 'NOT RUN', steps: [], trace: 'events.jsonl'
    }
    this.record('start', {})
    assert.equal(this.summary.bundleSha256, fixtures['render.js'], 'Fixture changed')
  }

  record(type, details) {
    const event = { type, ...details, sha: this.summary.sha, monotonicNs: process.hrtime.bigint().toString() }
    appendFileSync(join(this.out, this.summary.trace), JSON.stringify(event) + '\n', { mode: 0o600 })
    save(join(this.out, 'run.json'), this.summary)
  }

  unavailable(id, reason, status = 'NOT RUN', required = false) {
    assert.ok(['NOT RUN', 'BLOCKED'].includes(status))
    const row = { id, host: 'unavailable', status, required, executed: false, reason, evidence: this.summary.trace }
    this.summary.steps.push(row)
    this.record('unavailable', row)
    console.log(status, id, reason)
  }

  async step(id, host, execute) {
    assert.match(id, /^[A-Za-z0-9_-]+$/)
    assert.ok(!this.summary.steps.some(row => row.id === id), 'Duplicate step ' + id)
    const row = {
      id, host, status: 'NOT RUN', executed: false, required: true, commands: [],
      started: new Date().toISOString(), evidence: id + '.log'
    }
    this.summary.steps.push(row)
    const log = join(this.out, row.evidence)
    const write = raw => appendFileSync(log, scrub(raw), { mode: 0o600 })
    this.record('step-start', { id, host })
    write('Build ' + this.summary.sha + ' · ' + host + ' · ' + id + '\n')
    try {
      const exec = async (argv, options) => {
        const index = row.commands.push(argv.map(scrub)) - 1
        if (this.summary.mode !== 'matrix') return command(argv, write, options)
        // Keep exact offsets into the redacted log. A later successful
        // cargo test cannot stand in for an empty test filter earlier on.
        const start = statSync(log).size
        await command(argv, write, options)
        const bytes = readFileSync(log).subarray(start)
        row.completions ??= []
        row.completions.push({ index, start, length: bytes.length, sha256: digest(bytes), exit: 0 })
      }
      const details = await execute({ write, exec })
      if (details) {
        write(JSON.stringify(details, null, 2) + '\n')
        row.details = details
      }
      row.status = 'PASS'
      row.executed = true
      row.exit = 0
    } catch (error) {
      row.status = error instanceof Blocked ? 'BLOCKED' : 'FAIL'
      row.executed = !(error instanceof Blocked)
      row.exit = error.exit ?? (row.executed ? 1 : null)
      row.reason = scrub(error.message)
      write(error.stack + '\n')
      console.error(readFileSync(log, 'utf8').split('\n').slice(-22).join('\n'))
    }
    row.finished = new Date().toISOString()
    this.record('step-end', { id, status: row.status, exit: row.exit })
    console.log(row.status, id, host)
    return row.status === 'PASS'
  }

  finish() {
    const { steps } = this.summary
    const failed = steps.some(row => row.status === 'FAIL')
    const incomplete = steps.filter(row => row.status !== 'PASS')
    this.summary.status = failed ? 'FAIL' : incomplete.some(row => row.required) ? 'BLOCKED'
      : steps.some(row => row.executed) ? 'PASS' : 'NOT RUN'
    this.summary.unexecuted = steps.filter(row => !row.executed).map(row => row.id)
    this.summary.finished = new Date().toISOString()
    this.record('end', { status: this.summary.status })
    console.log(this.summary.mode, this.summary.status, join(this.out, 'run.json'))
    if (process.env.GITHUB_STEP_SUMMARY && this.summary.mode !== 'test') {
      const rows = steps.map(row => '| ' + row.id + ' | ' + row.status + ' | ' + row.host + ' |')
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
        '### Domport ' + this.summary.mode, 'Commit \x60' + this.summary.sha + '\x60',
        '', '| Step | Result | Host |', '|---|---|---|', ...rows,
        '', 'Only full acceptance runs can establish native end-to-end coverage.', ''
      ].join('\n'))
    }
    return failed ? 1 : this.summary.status === 'PASS' ? 0 : 2
  }
}
