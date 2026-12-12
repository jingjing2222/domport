import { execFileSync } from 'node:child_process'
import { plan } from './plan.mjs'
import { materialize } from './assets.mjs'
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const schedule=plan({sha,platform:'android',stage:'integration',physical:false})
const evidence=await materialize(process.argv[2],schedule)
if (evidence.payloads.length!==4) throw Error('Incomplete fixture')
