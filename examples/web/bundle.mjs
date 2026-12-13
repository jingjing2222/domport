import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { build } from 'esbuild'
import ts from 'typescript'
import { stableJSON } from '../../contracts/codegen/shared.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const catalog = JSON.parse(readFileSync(join(root, 'generated/extensions/capability.json')))
const platforms = ['ios', 'android']
const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff
const distinct = values => new Set(values).size === values.length
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function validFeature(f, minor) {
  return typeof f?.id === 'string' && positive(f.major) && (minor === 0 || positive(minor)) &&
    Array.isArray(f.methods) && f.methods.length > 0 && f.methods.every(positive) && distinct(f.methods)
}

/** Validate an explicit or generated requirements file against the P03
 * catalog and any required methods against actual registration snapshots.
 * An installed package, or the catalog alone, never proves host support. */
export function validateRequirements(manifest, { targets = platforms, provides = [] } = {}) {
  if (manifest?.format !== 1 || Object.keys(manifest).length !== 2 || !Array.isArray(manifest.features) ||
    !distinct(manifest.features.map(f => f?.id)) || !Array.isArray(targets) || !targets.length ||
    targets.some(t => !platforms.includes(t)) || !distinct(targets)) {
    throw new Error('Invalid requirements or target list')
  }
  const hosts = new Map()
  for (const host of provides) {
    if (host?.format !== 1 || !platforms.includes(host.target) || hosts.has(host.target) ||
      !Array.isArray(host.features) || !distinct(host.features.map(f => f?.id)) ||
      !host.features.every(f => validFeature(f, f?.minor))) throw new Error('Invalid registration snapshot')
    hosts.set(host.target, host.features)
  }
  for (const feature of manifest.features) {
    const contract = catalog.contracts.find(c => c.id === feature?.id)
    if (!validFeature(feature, feature?.minMinor) || Object.keys(feature).length !== 5 ||
      typeof feature.required !== 'boolean' || !contract || contract.major !== feature.major ||
      feature.minMinor < contract.minor || !feature.methods.every(id => contract.methods.some(m => m.id === id))) {
      throw new Error('Invalid requirement ' + feature?.id)
    }
    if (!feature.required) continue
    for (const target of targets) {
      const registration = hosts.get(target)?.find(r => r.id === feature.id)
      if (!contract.targets.includes(target) || registration?.major !== feature.major ||
        registration.minor < feature.minMinor || !feature.methods.every(id => registration.methods.includes(id))) {
        throw new Error('Missing required contract ' + feature.id + ' for ' + target)
      }
    }
  }
  return manifest
}

function lexicalSlots(code) {
  const file = ts.createSourceFile('app.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const slots = new Set()
  function visit(node) {
    if (ts.isIdentifier(node) && node.text.startsWith('__dp_')) slots.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return slots
}

// The entry subpath must have contributed bytes after tree shaking. Confirm
// which generated method slots actually survived in that output. Comments
// and strings are ignored. Unrecognized grant names are build errors.
export function requirementsPlugin(options, receive) {
  return {
    name: 'domport-requirements',
    setup(builder) {
      builder.onEnd(result => {
        if (result.errors.length) return
        const outputs = Object.values(result.metafile.outputs)
        if (outputs.length !== 1 || result.outputFiles.length !== 1) throw new Error('Expected a single bundled JavaScript entry')
        const inputs = outputs[0].inputs
        // A classic entry ships its original top-level scope. esbuild may
        // discard a global function that a later script can still call.
        let deployed
        if (options.classic) {
          const entry = builder.initialOptions.stdin
          const modules = Object.values(result.metafile.inputs)
          if (!entry?.sourcefile?.endsWith('.js') || modules.length !== 1 ||
              modules[0].imports.length || modules[0].format === 'cjs') {
            throw new Error('Expected a standalone classic script')
          }
          deployed = Buffer.from(entry.contents).toString('utf8')
          new Script(deployed, { filename: entry.sourcefile })
        } else deployed = result.outputFiles[0].text
        const slots = lexicalSlots(deployed)
        const required = new Set(options.required ?? [])
        const features = []
        for (const c of catalog.contracts) {
          const name = c.entry === '.' ? 'index' : c.entry.slice(2)
          const source = 'packages/' + c.package.slice('@domport/'.length) + '/' + name + '.js'
          if (options.classic || !(inputs[source]?.bytesInOutput > 0)) continue
          const methods = c.methods.filter(m => slots.delete(m.slot)).map(m => m.id)
          if (!methods.length) throw new Error('Missing generated method slots for ' + c.id)
          features.push({ id: c.id, major: c.major, minMinor: c.minor, methods, required: required.delete(c.id) })
        }
        if (slots.size) throw new Error('Unexpected grant in output ' + [...slots])
        if (required.size) throw new Error('Required feature absent from output ' + [...required])
        receive(validateRequirements({ format: 1, features }, options))
      })
    },
  }
}

/** Produce one browser entry, regardless of the number of deployment targets.
 * A plain, prebuilt classic script may be preserved byte for byte. No build
 * or manifest is needed for a remote document. */
export async function bundle(entry, options = {}) {
  if (options.module && options.classic) throw new Error("Choose one script kind")
  const path = resolve(entry)
  // The parser, grant scanner, digest and caller must see the same bytes.
  const original = options.classic ? readFileSync(path) : undefined
  let requirements
  const result = await build({
    absWorkingDir: root,
    ...(original
      ? { stdin: { contents: original, sourcefile: path, resolveDir: dirname(path) } }
      : { entryPoints: [path] }),
    nodePaths: [join(here, 'node_modules')],
    bundle: true, format: options.module ? 'esm' : 'iife', platform: 'browser', target: 'es2022',
    minify: options.module === true,
    treeShaking: true, metafile: true, write: false, logLevel: 'silent',
    // Keep framework output reproducible under different NODE_ENV values.
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [requirementsPlugin(options, manifest => { requirements = manifest })],
  })
  const inputs = Object.keys(Object.values(result.metafile.outputs)[0].inputs)
  const code = original ?? result.outputFiles[0].contents
  return { code, inputs, requirements, manifest: Buffer.from(stableJSON(requirements)), sha256: digest(code) }
}
