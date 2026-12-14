// Compile the same Android sources as the release benchmark. Only JUnit
// runs. No APK is installed and the mutation process never sends input.
import assert from 'node:assert/strict'
import { startupTarget,startupFamily } from './verdict.mjs'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const [option,filter,...extra]=process.argv.slice(2)
assert.equal(option,'--tests')
assert.equal(extra.length,0)
const {name,marker}=startupTarget(filter)
const task='tests/bench-startup/android'
const work=resolve(task,'build/tap')
const raw=join(work,'res/raw')
mkdirSync(raw,{recursive:true})
const certificate=join(raw,'fixture_ca.pem')
// Resource linking requires a certificate even for the offline JVM test.
// Use only an ephemeral public certificate and discard the private key.
if(!existsSync(certificate))execFileSync('openssl',['req','-x509','-newkey','rsa:2048',
  '-nodes','-keyout','/dev/null','-out',certificate,'-days','1','-subj','/CN=Domport-JUnit'],
  {stdio:'ignore',timeout:30000})
const result=spawnSync('platforms/android/gradlew',['--offline','--no-build-cache','--console=plain','-p',task,'--max-workers=1',
  '--project-cache-dir',join(work,'cache'),'-PdomportProvisional','-PbenchRoot='+work,
  '-PbenchId=dev.domport.startup.r0000000000000001',':testReleaseUnitTest','--rerun',option,filter],
  {stdio:'inherit',timeout:720000})
assert.ifError(result.error)
assert.equal(result.signal,null)
assert(Number.isInteger(result.status))
const classes=join(work,'app-build/tmp/kotlin-classes')
function digest(variant,stem) {
  const dir=join(classes,variant,'dev/domport/bench')
  const family=startupFamily(readdirSync(dir),stem)
  const parts=family.map(f=>[f,createHash('sha256').update(readFileSync(join(dir,f))).digest('hex')])
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
const code=digest('release',name)
const test=digest('releaseUnitTest',name+'Test')
console.log(marker,code,test,filter)
process.exitCode=result.status
