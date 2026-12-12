import { createServer } from 'node:https'
import { check, digest, publicKeyBytes } from './format.js'
import { checkTransition } from './policy.js'
import { packagePath, channelPath, verifyChannel, verifyRollback } from './channel.js'
import { verifyPackage } from './package.js'

function respond(req,res,contents,type,immutable) {
  const etag = '"'+contents.sha256+'"'
  const headers = {
    'etag':etag, 'cache-control':immutable?'public, max-age=31536000, immutable':'no-cache, must-revalidate',
    'accept-ranges':'bytes', 'content-type':type, 'x-content-type-options':'nosniff',
  }
  if (req.headers['if-none-match']?.split(',').some(v=>[etag,'W/'+etag,'*'].includes(v.trim()))) {
    return res.writeHead(304,headers).end()
  }
  let status=200, body=contents.bytes
  const range=req.headers.range
  if (range && req.method==='GET' && (!req.headers['if-range'] || req.headers['if-range']===etag)) {
    const match=/^bytes=(\d*)-(\d*)$/.exec(range)
    const length=body.length
    const start=match?.[1]?Number(match[1]):Math.max(0,length-Number(match?.[2]))
    const last=match?.[1] && match[2]?Math.min(length-1,Number(match[2])):length-1
    if (!match || !(start>=0 && start<=last && start<length)) {
      return res.writeHead(416,{...headers,'content-range':'bytes */'+length}).end()
    }
    headers['content-range']='bytes '+start+'-'+last+'/'+length
    body=body.subarray(start,last+1)
    status=206
  }
  res.writeHead(status,{...headers,'content-length':body.length})
  res.end(req.method==='HEAD'?undefined:body)
}

// The TLS listener holds public verification keys only. Publication is a
// local host operation. There is intentionally no upload or signing endpoint.
export function deployment({tls,publicKey,rollbackKey,host,clock=()=>Math.floor(Date.now()/1000)}) {
  check(tls?.key && tls.cert,'a TLS identity is required')
  if (rollbackKey) check(!publicKeyBytes(rollbackKey).equals(publicKeyBytes(publicKey)),
    'an independent approval key is required')
  const packages=new Map(), versions=new Map(), path=channelPath(host)
  let active, channel, highWater=0
  const server=createServer({key:tls.key,cert:tls.cert,minVersion:'TLSv1.2'}, (req,res)=>{
    if (req.method!=='GET' && req.method!=='HEAD') {
      return res.writeHead(405,{'allow':'GET, HEAD'}).end()
    }
    if (channel && req.url===path) {
      if (channel.expires && clock()>=channel.expires) return res.writeHead(503,{'cache-control':'no-store'}).end()
      return respond(req,res,channel,'application/vnd.domport.channel',false)
    }
    const release=packages.get(req.url)
    if (release) return respond(req,res,release,'application/vnd.domport.package',true)
    res.writeHead(404,{'cache-control':'no-store'}).end()
  })
  function publish(packageBytes,channelBytes) {
    const pkg=Buffer.from(packageBytes), announcement=Buffer.from(channelBytes)
    const release=verifyPackage(pkg,{publicKey,host})
    const record=verifyChannel(announcement,{publicKey,host})
    const version=release.manifest.version, hash=release.sha256
    check(hash===record.sha256 && pkg.length===record.size && record.version===version,'package/channel mismatch')
    check(!versions.has(version) || versions.get(version)===hash,'release version already bound')
    if (active) checkTransition(active.manifest,release.manifest)
    let expires
    if (active && version<active.manifest.version) {
      check(record.approval,'downgrade needs explicit approval')
      expires=verifyRollback(Buffer.from(record.approval,'hex'),active,release,
        {rollbackKey,publicKey,now:clock()}).expires
    } else {
      check(version>=highWater,'version below high-water mark')
      check(!record.approval,'unexpected rollback authorization')
    }
    versions.set(version,hash)
    packages.set(packagePath(hash),{bytes:pkg,sha256:hash})
    channel={bytes:announcement,sha256:digest(announcement),expires}
    active=release
    highWater=Math.max(highWater,version)
    return {path,resource:packagePath(hash),sha256:hash}
  }
  return {server,publish}
}
