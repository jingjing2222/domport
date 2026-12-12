import { pathToFileURL } from 'node:url'
import { run } from '../../contracts/codegen/main.mjs'

export { run, run as codegen }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
