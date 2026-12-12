import { inventory, dependencies } from './assets.js'
import { check, canonical, digest, seal, unseal } from './format.js'
import { byteOrder, checkTransition, mimeFor, targets, validateIndex } from './policy.js'

const emptyRequirements = {format:1,features:[]}
const initialSchema = {readMin:1,readMax:1,write:1}

function bundleRequirements(contents,requires) {
  const file = contents.get('domport.requires.json')
  if (!file) return requires??emptyRequirements
  const declared = JSON.parse(file.toString('utf8'))
  check(!requires || canonical(requires)===canonical(declared),'bundle requirements mismatch')
  return declared
}

export async function pack({directory, release, host, privateKey, headers={}, previous}) {
  const contents = await inventory(directory)
  const {firstScreen:explicit=[],...fields} = release
  const index = {format:1,targets,entry:'index.html',schema:initialSchema,...fields,
    requires:bundleRequirements(contents,fields.requires)}
  const {firstScreen,queries} = dependencies(index,contents,explicit)
  index.firstScreen=firstScreen
  for (const path of Object.keys(headers)) check(contents.has(path),'unmapped response headers')
  index.files = Array.from(contents,([path,bytes])=>({
    path, mime:mimeFor(path), size:bytes.length, sha256:digest(bytes),
    queries:[...(queries.get(path)??[''])].sort(byteOrder),
    headers:Object.hasOwn(headers,path)?headers[path]:[],
  }))
  validateIndex(index,host)
  if (previous) checkTransition(previous,index)
  const prefix = seal('DPK1',index,privateKey)
  const bytes = Buffer.concat([prefix,...contents.values()])
  return {bytes, manifest:JSON.parse(canonical(index)), sha256:digest(bytes)}
}

// Deployment verification is deliberately eager. Native startup has a separate
// fast path and verifies each signed resource immediately before it is served.
export function verifyPackage(bytes,{publicKey,host}) {
  const {value:manifest,payload} = unseal('DPK1',bytes,publicKey,true)
  check(validateIndex(manifest,host)===bytes.length-payload,'truncated or trailing package data')
  const contents = new Map()
  let offset=payload
  for (const file of manifest.files) {
    const data=bytes.subarray(offset,offset+file.size)
    check(digest(data)===file.sha256,'file hash mismatch at '+file.path)
    offset+=file.size
    contents.set(file.path,data)
  }
  check(canonical(bundleRequirements(contents,manifest.requires))===canonical(manifest.requires),
    'inconsistent requirements')
  const graph=dependencies(manifest,contents,manifest.firstScreen)
  check(canonical(graph.firstScreen)===canonical(manifest.firstScreen),'omitted first-screen dependency')
  for (const file of manifest.files) {
    const expected=[...(graph.queries.get(file.path)??[''])].sort(byteOrder)
    check(canonical(file.queries)===canonical(expected),'unsigned dependency query')
  }
  return {manifest,sha256:digest(bytes)}
}
