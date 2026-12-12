// Real production runtimes exercise the generated interfaces and the task
// loop. Native adapter, differential and full framework coverage live in W06.
import { buildSync } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = process.argv[2]
const root = fileURLToPath(new URL('../../', import.meta.url))
mkdirSync(out)
const sources = {
  react: `
    import { createElement as h, useState } from 'react'
    import { createRoot, hydrateRoot } from 'react-dom/client'
    function Counter() {
      const [n, set] = useState(0)
      return h('button', {onClick: () => set(v => v + 1)}, String(n))
    }
    const root = document.querySelector('main')
    if (root.firstChild) hydrateRoot(root, h(Counter))
    else createRoot(root).render(h(Counter))
  `,
  vue: `
    import { h, createApp, createSSRApp, ref } from 'vue'
    const root = document.querySelector('main')
    const app = root.firstChild ? createSSRApp : createApp
    app({setup(){
      const n = ref(0)
      return () => h('button', { onClick: () => n.value++ }, String(n.value))
    }}).mount(root)
  `,
}
for (const [name, contents] of Object.entries(sources)) {
  buildSync({
    stdin: { contents, sourcefile: name + '.mjs', resolveDir: root },
    outfile: join(out, name + '.js'), format:'iife', platform:'browser', target:'es2022', bundle:true, minify:true,
    define: { 'process.env.NODE_ENV':'"production"', __VUE_OPTIONS_API__:'true', __VUE_PROD_DEVTOOLS__:'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__:'true' },
  })
}
