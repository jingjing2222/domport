import { parseArgs } from 'node:util'
import { interaction } from './index.mjs'

const { values } = parseArgs({ options: Object.fromEntries(
  ['out','platform','stage','sha','base','head','mode'].map(name => [name, { type: 'string' }])) })
const result = await interaction(values)
console.log(JSON.stringify(result))
if (result.status !== 'PASS') process.exitCode = result.status === 'UNEXECUTED' ? 2 : 1
