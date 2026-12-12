import { generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pack } from '../../../packages/ota/index.js'

const json = async path=>JSON.parse(await readFile(new URL('../../../'+path,import.meta.url)))
export const baseline = Object.freeze({app:'catalog',channel:'stable',origin:'https://catalog.test',
  mount:'/app/',engine:'0.1.0',abi:1})

export async function identity(directory) {
  const ssl = (...args)=>execFileSync('openssl',args,{cwd:directory,stdio:'ignore'})
  const req=['req','-newkey','rsa:2048','-nodes']
  ssl(...req,'-x509','-days','1','-subj','/CN=Domport OTA test root',
    '-addext','basicConstraints=critical,CA:TRUE','-keyout','root.key','-out','root.pem')
  ssl(...req,'-subj','/CN=localhost','-keyout','server.key','-out','request.csr')
  await writeFile(join(directory,'server.ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n')
  ssl('x509','-req','-in','request.csr','-CA','root.pem','-CAkey','root.key',
    '-CAcreateserial','-days','1','-extfile','server.ext','-out','server.pem')
  return {ca:await readFile(join(directory,'root.pem')),
    tls:{key:await readFile(join(directory,'server.key')),cert:await readFile(join(directory,'server.pem'))}}
}

export async function withBuild(run) {
  const directory=await mkdtemp(join(tmpdir(),'domport-pack-'))
  try {
    const dist=join(directory,'dist')
    const put=async (name,bytes)=>{
      const file=join(dist,name)
      await mkdir(join(file,'..'),{recursive:true})
      await writeFile(file,bytes)
    }
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40">'+
      '<rect width="80" height="40" fill="#309266"/></svg>'
    await put('index.html','<!doctype html><meta charset="utf-8">'+
      '<link rel="stylesheet" href="css/app.css"><link rel="preload" href="first.json" as="fetch">'+
      '<article><h1>Catalog</h1><img src="tile.svg?rev=2" srcset="large.svg 2x" alt="Tile"></article>'+
      '<script type="module" src="./js/main.js"></script>')
    await put('css/app.css','@import "palette.css"; @font-face{font-family:test;src:url("../type.woff2")}'+
      'article{background-image:url(../tile.svg#hero)}')
    await put('css/palette.css',':root { color: #303030 }')
    await put('type.woff2',Buffer.from([119,79,70,50,0,9,32,255])) // opaque binary transfer sentinel
    await put('tile.svg',svg)
    await put('large.svg',svg)
    await put('js/main.js','import {label} from "./text.js";document.title=label;'+
      'export const more = () => import("./more.js");')
    await put('js/text.js','export const label="Catalog"')
    await put('js/more.js','export const url=new URL("../more.json",import.meta.url)')
    await put('first.json','{"title":"Catalog"}')
    await put('more.json','{"page":2}')
    await put('extra.txt','Not needed before the first paint.')
    const generated=await json('generated/extensions/capability.json')
    const targets={android:structuredClone(generated),ios:structuredClone(generated)}
    const {privateKey,publicKey}=generateKeyPairSync('ed25519')
    const rollback=generateKeyPairSync('ed25519')
    const host={...baseline,targets}
    const release={...baseline,version:1}
    const headers={'index.html':[['content-security-policy',"default-src 'self'"],
      ['referrer-policy','strict-origin'],['x-content-type-options','nosniff']]}
    const defaults={host,release,directory:dist,privateKey,headers}
    await run({directory,dist,put,host,release,privateKey,publicKey,rollback,headers,
      build:options=>pack({...defaults,...options})})
  } finally { await rm(directory,{recursive:true,force:true}) }
}
