import { existsSync, globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { diagnostic, identifier, stableJSON } from '../../../../contracts/codegen/shared.mjs'
import { analyzeAll } from './analyze.mjs'
import { esm, typescript } from './esm.mjs'
import { jniHeader, kotlin } from './kotlin.mjs'
import { key, pairs } from './model.mjs'
import { rust } from './rust.mjs'
import { swift } from './swift.mjs'

export function discover(root) {
  const sources = globSync('packages/*/specs/*.domport.ts', { cwd: root }).sort()
  if (!sources.length) throw diagnostic('DP110', 'No .domport.ts contracts')
  return sources.map(path => {
    const [, pkg, , file] = path.split('/')
    const slug = file.slice(0, -'.domport.ts'.length)
    if (![pkg, slug].every(name => /^[a-z][a-z0-9-]*$/.test(name))) throw diagnostic('DP110', 'Invalid package or feature name', { file: path })
    return {
      path, packageName: '@domport/' + pkg,
      entry: pkg === slug ? '.' : './' + slug,
      source: readFileSync(resolve(root, path), 'utf8'),
    }
  })
}

function signature(m) {
  const { args, returns, scope, thread } = m
  return createHash('sha256').update(stableJSON({ args, returns, scope, thread })).digest('hex')
}

export function checkLedger(contracts, ledger) {
  for (const c of contracts) {
    const known = ledger[`${c.id}@${c.major}`]
    if (!known || known.minor > c.minor) throw diagnostic('DP111', `Unrecorded or downgraded contract ${c.id}`)
    if (stableJSON(known.targets) !== stableJSON(c.targets) || known.testOnly !== c.testOnly) {
      throw diagnostic('DP111', `Changed targets or visibility for ${c.id}`)
    }
    for (const method of c.methods) {
      const previous = known.methods[method.id]
      if (!previous || known.retired.includes(method.id) ||
        method.name !== previous.name || signature(method) !== previous.signature) {
        throw diagnostic('DP111', `Unrecorded, incompatible or retired method ${c.id}#${method.id}`)
      }
    }
    for (const id of Object.keys(known.methods)) {
      if (!c.methods.some(m => m.id === Number(id)) && !known.retired.includes(Number(id))) {
        throw diagnostic('DP111', `Removed method ${c.id}#${id} without retirement`)
      }
    }
  }
}

export function ledgerEntries(contracts) {
  return Object.fromEntries(contracts.map(c => [`${c.id}@${c.major}`, {
    minor: c.minor, targets: c.targets, testOnly: c.testOnly, retired: [],
    methods: Object.fromEntries(c.methods.map(m => [m.id, { name: m.name, signature: signature(m) }])),
  }]))
}

export function compile(inputs) {
  const contracts = analyzeAll(inputs)
  if (contracts.length === 0) throw diagnostic('DP110', 'No extension contracts')
  const symbols = new Set()
  const bindings = pairs(contracts).map(([c, m]) => {
    const name = identifier(key(c, m), 'snake')
    if (symbols.has(name)) throw diagnostic('DP101', 'Duplicate native dispatch name ' + name, { file: c.source })
    symbols.add(name)
    return { slot: m.slot, capability: c.id, major: c.major, minor: c.minor, method: m.id, testOnly: c.testOnly }
  })
  const outputs = new Map([
    ['generated/extensions/capability.json', stableJSON({ format: 1, contracts })],
    ['generated/extensions/grants.json', stableJSON({ format: 1, bindings })],
    ['generated/extensions/rust/mod.rs', rust(contracts)],
  ])
  const ios = swift(contracts), android = kotlin(contracts)
  if (ios) outputs.set('generated/extensions/ios/DomportExtensions.swift', ios)
  if (android) {
    outputs.set('generated/extensions/android/DomportExtensions.kt', android)
    outputs.set('generated/extensions/android/domport_jni.h', jniHeader)
  }
  for (const c of contracts) {
    if (!/^@domport\/[a-z][a-z0-9-]*$/.test(c.package) || !/^\.(?:\/[a-z][a-z0-9-]*)?$/.test(c.entry)) {
      throw diagnostic('DP110', 'Invalid workspace package entry', { file: c.source })
    }
    const base = 'packages/' + c.package.slice('@domport/'.length) + '/' + (c.entry === '.' ? 'index' : c.entry.slice(2))
    outputs.set(base + '.js', esm(c))
    outputs.set(base + '.d.ts', typescript(c))
  }
  return { contracts, outputs }
}

export function generate({ root, check = false, args = [] }) {
  if (args.length) throw diagnostic('DP110', 'Unexpected native generator arguments')
  const { contracts, outputs } = compile(discover(root))
  const ledger = JSON.parse(readFileSync(new URL('./permanent-ids.json', import.meta.url), 'utf8'))
  checkLedger(contracts, ledger)
  for (const path of globSync('generated/extensions/**/*', { cwd: root, withFileTypes: true })) {
    if (!path.isFile()) continue
    const target = relative(root, join(path.parentPath, path.name)).split(sep).join('/')
    if (!outputs.has(target)) throw diagnostic('DP112', 'Stale generated file ' + target)
  }
  const stale = []
  for (const [path, data] of outputs) {
    const file = resolve(root, path)
    if (existsSync(file) && readFileSync(file, 'utf8') === data) continue
    if (check) stale.push(path)
    else {
      mkdirSync(dirname(file), { recursive: true })
      const temp = file + '.tmp-' + process.pid
      writeFileSync(temp, data, { flag: 'wx' })
      renameSync(temp, file)
    }
  }
  if (stale.length) throw diagnostic('DP112', 'Missing or out-of-date output ' + stale.join(', '))
  return { contracts, outputs }
}
