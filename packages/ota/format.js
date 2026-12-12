// DPK1 = signed index followed by the payloads in index order. No executable
// installer, absolute local path, unpack hook, runtime bytecode or nested zip.
import { createHash, createPublicKey, sign, verify } from 'node:crypto'
import { TextDecoder } from 'node:util'

export const limits = Object.freeze({files:4096, file:64<<20, payload:256<<20, index:4<<20})
export const digest = data => createHash('sha256').update(data).digest('hex')
export const check = (condition, message) => {
  if (!condition) throw new Error('Domport OTA ' + message)
}
export function object(value, fields, description) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...fields].sort().join('\0') &&
    fields.every(field=>Object.hasOwn(value,field)), 'invalid '+description)
}
export function natural(n, label, allowZero = false) {
  check(Number.isSafeInteger(n) && n >= (allowZero?0:1) && n<=0xffffffff, 'invalid '+label)
}
export function identifier(text, label) {
  check(typeof text==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(text), 'invalid '+label)
  return text
}
export function origin(text) {
  const url = new URL(text)
  check(url.protocol==='https:' && text===url.origin, 'expected a canonical HTTPS origin')
  return text
}
export function pathKey(text) {
  check(typeof text==='string' && text.length>0 && Buffer.byteLength(text)<=1024 &&
    text.normalize('NFC')===text && text.isWellFormed() && !/[\\%:?#\x00-\x1f\x7f]/u.test(text) &&
    text.split('/').every(part=>part && !part.startsWith('.') && !/[. ]$/.test(part) &&
      Buffer.byteLength(part)<=240),'invalid relative file path')
  return text
}
export function mountPath(value) {
  check(typeof value==='string' && value.startsWith('/') && value.endsWith('/') &&
    (value==='/' || (pathKey(value.slice(1,-1)) && /^\/[A-Za-z0-9_./-]+\/$/.test(value))),
    'invalid mount path')
  return value
}
export function fileURL(index,path) {
  return index.origin+index.mount+pathKey(path).split('/').map(encodeURIComponent).join('/')
}
const safeHeaders = new Set(['cache-control','content-language','content-security-policy',
  'content-security-policy-report-only','cross-origin-embedder-policy','cross-origin-opener-policy',
  'cross-origin-resource-policy','permissions-policy','referrer-policy','x-content-type-options',
  'access-control-allow-origin','timing-allow-origin','x-frame-options','link','vary'])
export function validateHeaders(headers) {
  check(Array.isArray(headers) && headers.length<=64,'invalid response header list')
  for (const pair of headers) {
    check(Array.isArray(pair) && pair.length===2 && safeHeaders.has(pair[0]) &&
      typeof pair[1]==='string' && pair[1].length<=8192 && /^[\t\x20-\x7e]*$/.test(pair[1]),
      'unsafe or malformed response header')
  }
}
export function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']'
  if (value && typeof value==='object') {
    return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}'
  }
  check(value===null || typeof value==='boolean' || typeof value==='string' && value.isWellFormed() ||
    Number.isSafeInteger(value),'noncanonical signed value')
  return JSON.stringify(value)
}
export function publicKeyBytes(key) {
  const publicKey=key?.type==='public'?key:createPublicKey(key)
  check(publicKey.asymmetricKeyType==='ed25519','expected Ed25519 public key')
  return Buffer.from(publicKey.export({format:'jwk'}).x,'base64url')
}
export function seal(tag, value, privateKey) {
  check(['DPK1','DPC1','DPR1'].includes(tag),'invalid signature domain')
  check(privateKey?.type==='private' && privateKey.asymmetricKeyType==='ed25519','expected Ed25519 private key')
  const body=Buffer.from(canonical(value))
  check(body.length<=limits.index,'metadata limit exceeded')
  const head=Buffer.alloc(8)
  head.write(tag)
  head.writeUInt32LE(body.length,4)
  const message=Buffer.concat([head,body])
  return Buffer.concat([message,sign(null,message,privateKey)])
}
export function unseal(tag, input, key, withBody=false) {
  check(key?.type==='public' && key.asymmetricKeyType==='ed25519','expected pinned Ed25519 public key')
  check(Buffer.isBuffer(input) && input.length>=72 && input.subarray(0,4).equals(Buffer.from(tag)),'invalid envelope')
  const n=input.readUInt32LE(4), end=n+8, payload=end+64
  check(n<=limits.index && (withBody ? payload<=input.length : payload===input.length),'bad signed length')
  check(verify(null,input.subarray(0,end),key,input.subarray(end,payload)), 'signature rejected')
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input.subarray(8,end))
  const value=JSON.parse(text)
  check(canonical(value)===text,'noncanonical signed data')
  return {value,payload}
}
