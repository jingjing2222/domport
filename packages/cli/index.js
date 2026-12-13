import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { run as codegen } from '../../contracts/codegen/main.mjs'
import { root } from '../../examples/rn/native.mjs'
import { execute } from './execute.js'
import { siteRequest, sites } from './sites.js'
import { compare } from './results.js'
import { ota } from './ota.js'

const usage = [
  'domport codegen [--kind all|native|webidl] [--check]',
  'domport build --output DIR',
  'domport compatibility --manifest FILE [--target ios|android] [--provides FILE ...]',
  'domport run --target ios|android --output DIR --example standard',
  'domport run --target ios|android --output DIR --document FILE --base-url HTTPS_URL',
  'domport run --target ios|android --output DIR --url HTTPS_URL',
  'domport run --target ios|android --output DIR --app ID [--channel NAME]',
  'domport sites --target ios|android --output DIR [--paired] [--stage STAGE --sha COMMIT]',
  'domport compare --input IOS_DIR --input ANDROID_DIR --output FILE',
  'domport ota pack|verify|serve|status|activate --manifest FILE'
].join('\n')
const single = { type:'string' }
const many = { type:'string', multiple:true }
const options = {
  codegen:{ kind:single, check:{ type:'boolean' } },
  build:{ output:single },
  compatibility:{ manifest:single, provides:many, target:single },
  run:{ target:single, output:single, example:single, url:single, app:single, channel:single,
    document:single, 'base-url':single },
  sites:{ target:single, output:single, paired:{ type:'boolean' }, stage:single, sha:single },
  compare:{ input:many, output:single },
  ota:{ manifest:single }
}
const json = path => JSON.parse(readFileSync(path))
export function command(argv) {
  const [command, ...args] = argv
  if (!Object.hasOwn(options, command)) throw new Error(usage)
  const action = command === 'ota' ? args.shift() : undefined
  const { values, tokens } = parseArgs({ args, options:options[command], tokens:true })
  const seen = new Set()
  for (const { name } of tokens) {
    if (seen.has(name) && !options[command][name]?.multiple) throw new Error('Repeated --' + name)
    seen.add(name)
  }
  const { target, output, example, app, channel, url, document, manifest } = values
  switch (command) {
    case 'sites': return siteRequest(values)
    case 'codegen': return { command, kind:values.kind ?? 'all', check:values.check ?? false }
    case 'build':
      assert.ok(output, 'Missing --output')
      return { command, output:resolve(output) }
    case 'compatibility':
      assert.ok(manifest, 'Missing --manifest')
      return { command, target, manifest, provides:values.provides ?? [] }
    case 'compare':
      assert.ok(output && values.input?.length === 2, 'Expected two --input directories and --output')
      return { command, inputs:values.input, output }
    case 'ota':
      assert.ok(['pack','verify','serve','status','activate'].includes(action) && manifest, usage)
      return { command, action, manifest }
    case 'run': {
      assert.ok(['ios','android'].includes(target) && output, usage)
      assert.equal([example,app,url,document].filter(v => v !== undefined).length, 1, 'Select one source')
      assert.ok((channel === undefined || app) && Boolean(document) === Boolean(values['base-url']), usage)
      if (example) {
        assert.equal(example, 'standard')
        return { command, target, output, example }
      }
      const source = app ? { kind:'app', appId:app, channel }
        : url ? { kind:'url', url }
        : { kind:'document', baseURL:values['base-url'], content:readFileSync(document) }
      if (source.kind !== 'app') {
        const base = new URL(source.url ?? source.baseURL)
        assert.ok(!base.username && !base.password && /^https?:$/.test(base.protocol),
          'Expected a web URL without embedded credentials')
      }
      return { command, target, output, source }
    }
  }
}

export async function dispatch(request, services = {}) {
  switch (request.command) {
    case 'codegen': return codegen([request.kind, ...(request.check ? ['--check'] : [])])
    case 'build':
      execFileSync(process.execPath, ['examples/web/build.mjs','--check','--deploy',request.output],
        { cwd:root, stdio:'inherit' })
      return { output:request.output }
    case 'compatibility': {
      const { validateRequirements } = await import('../../examples/web/bundle.mjs')
      validateRequirements(json(request.manifest), { provides:request.provides.map(json),
        targets:request.target ? [request.target] : undefined })
      return { compatible:true }
    }
    case 'run': return execute(request)
    case 'sites': return sites(request)
    case 'compare': return compare(request.inputs, request.output)
    case 'ota': return ota(request, services)
    default: throw new Error(usage)
  }
}

export async function main(argv) {
  if (!argv.length || argv[0] === '--help') { console.log(usage); return }
  const result = await dispatch(command(argv))
  if (result !== undefined) console.log(JSON.stringify(result))
}
