import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publicKeyBytes } from '../../../packages/ota/index.js'
import { withBuild } from '../pack/fixture.mjs'

export async function entries(dir) {
  await mkdir(dir, { recursive:true })
  const save = (name, bytes) => writeFile(join(dir,name),bytes,{flag:'wx'})
  await withBuild(async ctx => {
    await rm(ctx.dist,{recursive:true})
    await save('signing.pub',publicKeyBytes(ctx.publicKey))
    await save('approval.pub',publicKeyBytes(ctx.rollback.publicKey))
    const launch = 'globalThis.activations=(globalThis.activations||0)+1;globalThis.inputs=0;' +
      'document.getElementById("card").addEventListener("click",()=>inputs++);'
    const fail = 'throw Error("startup")'
    const written = source => 'document.write(' + JSON.stringify('<script>' + source + '</script>') + ');'
    for (const [version, element, script] of [
      [1,'<script src="main.js"></script>',launch],
      [2,'<script defer src="main.js"></script>',launch],
      [3,'<script defer src="main.js"></script>',fail],
      [4,'<script>' + fail + '</script>',''],
      [5,'<script>' + launch + '</script><script async src="main.js"></script>',fail],
      [6,'<script type="module" src="main.js"></script>','await Promise.reject(Error("module"));'],
      [7,'<script src="main.js"></script>',fail],
      [8,'<script type="module" src="main.js"></script>',
        'await new Promise(resolve=>{globalThis.confirmLaunch=resolve});' + launch],
      [9,'<script src="main.js"></script>',written(fail) + written(launch)],
      [10,'<script src="main.js"></script>',written(launch)],
      [11,'<script>' + launch + '</script>',''],
      [12,'<script src="main.js"></script>',written(launch) + 'globalThis.outerFinished=true;'],
      [13,'<script type="module">' + launch + '</script>',''],
    ]) {
      await ctx.put('index.html','<!doctype html><html><body><div id="card" style="background:blue;width:120px;height:48px"></div>'+
        element+'</body></html>')
      await ctx.put('main.js',script || 'void 0')
      const scripts = version >= 11 ? "'self'" : "'self' 'unsafe-inline'"
      const release = await ctx.build({ release:{...ctx.release,version}, headers:{
        'index.html':[['content-security-policy',`default-src 'self'; script-src ${scripts}; style-src 'unsafe-inline'`]]
      } })
      await save(version+'.dpk',release.bytes)
    }
  })
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await entries(process.argv[2])
