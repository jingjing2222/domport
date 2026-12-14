// The manifest identifies an existing native registration. The trusted host
// supplies the local control socket separately through its environment.
import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, isAbsolute } from 'node:path'

async function dispatch(command,{manifest}) {
  const service=process.env.DOMPORT_RECOVERY_SOCKET
  assert.ok(service && isAbsolute(service) && !service.includes('\0'),'A native recovery socket is required')
  const [directory,socket,file]=await Promise.all([lstat(dirname(service)),lstat(service),lstat(manifest)])
  assert.ok(directory.isDirectory() && socket.isSocket(),'Invalid native recovery socket')
  for (const item of [directory,socket]) {
    assert.equal(item.uid,process.getuid(),'Controller owner mismatch')
    assert.equal(item.mode & 0o077,0,'Shared controller is not permitted')
  }
  assert.ok(file.isFile() && file.size<=4096,'Invalid operation manifest')
  const config=JSON.parse(await readFile(manifest,'utf8'))
  assert.deepEqual(Object.keys(config).sort(),['account','app','channel','format'])
  assert.equal(config.format,1)
  for (const key of ['app','channel','account']) {
    assert.ok(typeof config[key]==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config[key]),
      'Invalid registration name')
  }
  const connection=createConnection({path:service})
  connection.setTimeout(10000,()=>connection.destroy(new Error('Recovery command timeout')))
  try {
    connection.write(JSON.stringify({...config,command})+'\n')
    const chunks=[]
    let size=0
    for await (const chunk of connection) {
      size+=chunk.length
      assert.ok(size<=65536,'Oversized controller reply')
      chunks.push(chunk)
    }
    const result=JSON.parse(Buffer.concat(chunks))
    assert.ok(result.app===config.app && result.channel===config.channel,'Native host denied registration')
    assert.ok(Array.isArray(result.launches) && result.launches.length<=128,'Missing launch log')
    assert.ok(['idle','pending','staged','current','failed'].includes(result.transfer),'Invalid transfer state')
    return result
  } finally { connection.destroy() }
}
export const status=request=>dispatch('status',request)
export const activate=request=>dispatch('activate',request)
