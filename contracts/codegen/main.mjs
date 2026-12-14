import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { diagnostic } from './shared.mjs'

export async function run(argv) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const [kind = 'all', ...args] = argv
  if (!['all', 'native', 'webidl'].includes(kind)) throw diagnostic('DP001', 'Unknown generator ' + kind)
  for (const name of kind === 'all' ? ['native', 'webidl'] : [kind]) {
    const url = new URL('../../packages/codegen/src/' + name + '/index.mjs', import.meta.url)
    if (!existsSync(url)) throw diagnostic('DP002', name + ' generator unavailable')
    const { generate } = await import(url)
    await generate({ root, check: args.includes('--check'), args: args.filter(s => s !== '--check') })
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
