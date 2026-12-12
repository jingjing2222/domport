import {
  check, identifier, limits, natural, object, origin, pathKey, mountPath, validateHeaders,
} from './format.js'

export const targets = Object.freeze(['android', 'ios'])
const media = new Map(Object.entries({
  html:'text/html', htm:'text/html', css:'text/css', js:'text/javascript', mjs:'text/javascript',
  json:'application/json', map:'application/json', webmanifest:'application/manifest+json',
  txt:'text/plain', xml:'application/xml', svg:'image/svg+xml', png:'image/png',
  ico:'image/x-icon', avif:'image/avif', jpeg:'image/jpeg', jpg:'image/jpeg', gif:'image/gif',
  webp:'image/webp', bmp:'image/bmp', apng:'image/apng', woff:'font/woff', woff2:'font/woff2',
  ttf:'font/ttf', otf:'font/otf', wasm:'application/wasm', mp4:'video/mp4',
  mp3:'audio/mpeg', webm:'video/webm', ogg:'audio/ogg', vtt:'text/vtt', bin:'application/octet-stream',
}))

export function mimeFor(path) {
  const suffix = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase()
  const type = media.get(suffix)
  check(type, 'unsupported file type at '+path)
  if (type.startsWith('text/') || ['application/json','image/svg+xml','application/xml',
    'application/manifest+json'].includes(type)) return type+'; charset=utf-8'
  return type
}

export function validateSchema(schema) {
  object(schema, ['readMin','readMax','write'], 'storage schema')
  for (const value of Object.values(schema)) natural(value,'storage schema')
  check(schema.readMin <= schema.write && schema.write <= schema.readMax,
    'release cannot read its own data')
}

export function checkTransition(oldRelease, next) {
  check(['app','channel','origin','mount'].every(field=>oldRelease[field]===next[field]),
    'release registration mismatch')
  for (const [writer,reader] of [[oldRelease,next],[next,oldRelease]]) {
    validateSchema(writer.schema)
    validateSchema(reader.schema)
    check(reader.schema.readMin <= writer.schema.write && writer.schema.write <= reader.schema.readMax,
      'incompatible storage rollback')
  }
}

export function validateRequirements(requirements) {
  object(requirements, ['format','features'], 'capability requirements')
  const {format,features} = requirements
  check(format===1 && Array.isArray(features) && features.length<=256,'capability format')
  const names = new Set()
  for (const f of features) {
    object(f, ['id','major','minMinor','required','methods'], 'feature')
    identifier(f.id,'feature name')
    natural(f.major,'feature major')
    natural(f.minMinor,'feature minor',true)
    check(!names.has(f.id) && typeof f.required==='boolean','duplicate or invalid feature')
    names.add(f.id)
    check(Array.isArray(f.methods) && f.methods.length && f.methods.length<=256 &&
      new Set(f.methods).size===f.methods.length,'invalid method set')
    for (const number of f.methods) natural(number,'method')
  }
  return requirements
}

// These are the installed registration snapshots for each target. A codegen
// contract describes a maximum set, not permission to invoke its methods.
export function checkHost(index, host) {
  check(host && targets.every(target=>Object.hasOwn(host.targets??{},target)),
    'both installed target registrations are required')
  check(['app','channel','origin','mount','engine','abi'].every(key=>index[key]===host[key]),
    'unapproved app mapping or incompatible host')
  for (const target of targets) {
    const registration = host.targets[target]
    check(registration?.format===1 && Array.isArray(registration.contracts), 'invalid target snapshot')
    for (const feature of index.requires.features) {
      if (!feature.required) continue
      const match = registration.contracts.find(entry =>
        entry.id===feature.id && entry.major===feature.major && entry.minor>=feature.minMinor &&
        entry.testOnly===false && entry.targets.includes(target) &&
        feature.methods.every(method=>entry.methods.some(m=>m.id===method)))
      check(match, 'missing required feature '+feature.id+' on '+target)
    }
  }
}

export function isHash(hash) {
  return typeof hash==='string' && /^[0-9a-f]{64}$/.test(hash)
}
export const byteOrder = (a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b))

export function validateIndex(index, host) {
  object(index, ['format','app','channel','version','origin','mount','entry','engine','abi','targets',
    'requires','schema','firstScreen','files'], 'manifest')
  check(index.format===1,'manifest version')
  for (const key of ['app','channel','engine']) identifier(index[key],key)
  for (const key of ['version','abi']) natural(index[key],key)
  origin(index.origin)
  mountPath(index.mount)
  pathKey(index.entry)
  check(mimeFor(index.entry).startsWith('text/html;'), 'expected HTML entry')
  check(Array.isArray(index.targets) && index.targets.length===targets.length &&
    targets.every((os,i)=>index.targets[i]===os), 'target OS mismatch')
  validateSchema(index.schema)
  validateRequirements(index.requires)
  checkHost(index,host)
  check(Array.isArray(index.files) && index.files.length>0 && index.files.length<=limits.files,'file count')
  let total=0, last=''
  const paths = new Set(), lookup = new Set()
  for (const file of index.files) {
    object(file, ['path','queries','headers','mime','size','sha256'], 'file record')
    const path = pathKey(file.path)
    const key = path.toLowerCase().normalize('NFC')
    check(byteOrder(last,path)<0 && !lookup.has(key),'duplicate, colliding or unsorted paths')
    check(mimeFor(path)===file.mime, 'MIME mismatch at '+path)
    validateHeaders(file.headers)
    check(Array.isArray(file.queries) && file.queries[0]==='' && file.queries.length<=256 &&
      file.queries.every((q,i)=>typeof q==='string' && q.length<=2048 &&
        (!i || (byteOrder(file.queries[i-1],q)<0 && q.startsWith('?') &&
          new URL(q,index.origin).search===q))), 'invalid query mapping')
    natural(file.size,'file size',true)
    total+=file.size
    check(file.size<=limits.file && total<=limits.payload && isHash(file.sha256),'invalid size or digest')
    lookup.add(key)
    paths.add(path)
    last=path
  }
  check(Array.isArray(index.firstScreen) && index.firstScreen.includes(index.entry) &&
    index.firstScreen.every((path,i)=>paths.has(path) && (!i||byteOrder(index.firstScreen[i-1],path)<0)),
    'missing or invalid first-screen asset')
  return total
}
