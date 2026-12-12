import { createPublicKey } from 'node:crypto'
import { verifyPackage } from './package.js'
import { canonical, check, identifier, limits, natural, object, publicKeyBytes, seal, unseal } from './format.js'
import { checkTransition, isHash, validateIndex } from './policy.js'

const common = ['app','channel','origin','mount']
const binding = index => Object.fromEntries(common.map(key=>[key,index[key]]))
const matches = (record,host) => common.every(key=>record[key]===host[key])

export const channelPath = ({app,channel}) => '/v1/apps/'+identifier(app,'app')+
  '/channels/'+identifier(channel,'channel')+'.dpc'
export function packagePath(hash) {
  check(isHash(hash),'invalid release digest')
  return '/v1/releases/'+hash+'.dpk'
}
function checkWindow(record) {
  natural(record.notBefore,'validity start')
  natural(record.expires,'expiration')
  check(record.expires>record.notBefore && record.expires-record.notBefore<=7*86400,'rollback validity window')
}
function rollbackRecord(from,to,notBefore,expires) {
  checkTransition(from.manifest,to.manifest)
  check(isHash(from.sha256) && isHash(to.sha256) && from.manifest.version>to.manifest.version &&
    from.sha256!==to.sha256, 'not a downgrade')
  const record = {format:1,...binding(to.manifest),fromVersion:from.manifest.version,fromDigest:from.sha256,
    toVersion:to.manifest.version,toDigest:to.sha256,notBefore,expires}
  checkWindow(record)
  return record
}

export function approveRollback(from,to,{privateKey,notBefore,expires}) {
  return seal('DPR1',rollbackRecord(from,to,notBefore,expires),privateKey)
}

export function verifyRollback(envelope,from,to,{rollbackKey,publicKey,now=Math.floor(Date.now()/1000)}) {
  check(rollbackKey && !publicKeyBytes(rollbackKey).equals(publicKeyBytes(publicKey)),
    'an independent approval key is required')
  const {value} = unseal('DPR1',envelope,rollbackKey)
  const expected = rollbackRecord(from,to,value.notBefore,value.expires)
  object(value,Object.keys(expected),'rollback authorization')
  check(Object.keys(expected).every(key=>value[key]===expected[key]),'rollback target mismatch')
  natural(now,'verification clock')
  check(now>=value.notBefore && now<value.expires,'rollback authorization outside validity window')
  return value
}

export function signChannel(release,{privateKey,host,approval}) {
  const {manifest,bytes,sha256} = release
  validateIndex(manifest,host)
  check(isHash(sha256) && Buffer.isBuffer(bytes),'invalid channel release')
  const verified=verifyPackage(bytes,{publicKey:createPublicKey(privateKey),host})
  check(sha256===verified.sha256 && canonical(manifest)===canonical(verified.manifest),
    'invalid signed release identity')
  check(approval===undefined || Buffer.isBuffer(approval),'rollback envelope required')
  return seal('DPC1',{format:1,...binding(manifest),version:manifest.version,sha256,size:bytes.length,
    engine:manifest.engine,abi:manifest.abi,approval:approval?.toString('hex')??null},privateKey)
}
export function verifyChannel(bytes,{publicKey,host}) {
  const {value} = unseal('DPC1',bytes,publicKey)
  object(value,['format',...common,'version','sha256','size','engine','abi','approval'],'channel record')
  check(value.format===1 && matches(value,host) && value.engine===host.engine && value.abi===host.abi,
    'wrong channel or host')
  natural(value.version,'channel version')
  natural(value.size,'channel size')
  check(value.size>=72 && value.size<=limits.payload+limits.index+72 && isHash(value.sha256),
    'bad channel payload')
  check(value.approval===null || typeof value.approval==='string' &&
    /^(?:[0-9a-f]{2}){72,8192}$/.test(value.approval),'bad approval envelope')
  return value
}
