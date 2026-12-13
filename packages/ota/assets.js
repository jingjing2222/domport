import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as html } from 'parse5'
import { parse as javascript } from 'acorn'
import { ancestor } from 'acorn-walk'
import { parse as css, walk } from 'css-tree'
import srcset from 'parse-srcset'
import { check, fileURL, limits, pathKey } from './format.js'
import { byteOrder, mimeFor } from './policy.js'

const utf8 = new TextDecoder('utf-8', {fatal:true})
export async function inventory(directory) {
  check((await lstat(directory)).isDirectory(),'expected a real build directory')
  const base = await realpath(directory)
  const files = new Map()
  let total = 0
  const stack = ['']
  while (stack.length) {
    const relative = stack.pop()
    const parent = relative ? join(base,relative.slice(0,-1)) : base
    check(await realpath(parent)===parent,'directory symlink')
    for (const name of await readdir(parent)) {
      const key = pathKey(relative+name)
      const path = join(parent,name)
      const meta = await lstat(path)
      if (meta.isDirectory()) {
        stack.push(key+'/')
        continue
      }
      check(meta.isFile() && meta.nlink===1,'non-regular file or link at '+key)
      check(files.size<limits.files && meta.size<=limits.file && total+meta.size<=limits.payload,
        'package limit exceeded')
      const fd = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await fd.stat()
        check(info.isFile() && info.ino===meta.ino && info.dev===meta.dev && info.nlink===1 &&
          info.size===meta.size && await realpath(path)===path, 'build directory changed')
        const contents = Buffer.alloc(info.size)
        for (let at=0;at<info.size;) {
          const {bytesRead} = await fd.read(contents,at,info.size-at,at)
          check(bytesRead>0,'incomplete build file')
          at+=bytesRead
        }
        const after = await fd.stat()
        check(after.size===info.size && after.mtimeMs===info.mtimeMs,'changed build file')
        if (mimeFor(key).endsWith('charset=utf-8')) utf8.decode(contents)
        total+=contents.length
        files.set(key,contents)
      } finally { await fd.close() }
    }
  }
  return new Map([...files].sort(([a],[b])=>byteOrder(a,b)))
}

function style(text, add, context='stylesheet') {
  const tree = css(text,{context,parseCustomProperty:true})
  walk(tree, {
    enter(node) {
      if (node.type==='Url') add(node.value,this.atrule?.name?.toLowerCase()==='import'?'style':undefined)
      if (node.type==='Atrule' && node.name.toLowerCase()==='import' &&
          node.prelude?.children.first?.type==='String') add(node.prelude.children.first.value,'style')
      if (node.type==='Function' && /^(?:-webkit-)?image-set$/i.test(node.name)) {
        node.children.forEach(item=>{ if (item.type==='String') add(item.value) })
      }
    },
  })
}

function literal(node) {
  if (node?.type==='Literal' && typeof node.value==='string') return node.value
  if (node?.type==='TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

function field(properties,name) {
  const property=properties?.findLast(p=>p.key &&
    (p.computed?literal(p.key):p.key.name??literal(p.key))===name)
  return property?.value
}
function importType(node) {
  const attributes=node.options ? field(node.options.properties,'with')?.properties : node.attributes
  return literal(field(attributes,'type'))
}

// Only inspect syntax. Build output, including inline scripts and classic
// workers, is never executed in the signing process.
function script(text, add, resolve, worker) {
  let tree
  try { tree=javascript(text,{ecmaVersion:'latest',sourceType:'module'}) }
  catch { tree=javascript(text,{ecmaVersion:'latest',sourceType:'script'}) }
  const source = node => {
    const specifier=literal(node.source)
    if (specifier!==undefined) {
      const json = importType(node)==='json'
      add(resolve(specifier),json?'json':'script')
    }
  }
  ancestor(tree, {
    ImportDeclaration:source, ExportNamedDeclaration:source, ExportAllDeclaration:source,
    ImportExpression:source,
    CallExpression(node) {
      if (node.callee.name==='importScripts') {
        for (const arg of node.arguments) {
          const path = literal(arg)
          if (path!==undefined) worker(path,'script')
        }
      }
    },
    NewExpression(node,ancestors) {
      if (node.callee.type!=='Identifier') return
      const path = literal(node.arguments[0]), base = node.arguments[1]
      if (path===undefined) return
      if (node.callee.name==='Worker' || node.callee.name==='SharedWorker') worker(path,'worker')
      if (node.callee.name==='URL' && base?.type==='MemberExpression' &&
        base.object.type==='MetaProperty' && base.object.meta.name==='import' &&
        base.property.name==='url') {
        const parent=ancestors.at(-2)
        const isWorker=parent?.type==='NewExpression' && ['Worker','SharedWorker'].includes(parent.callee.name)
        add(path,isWorker?'worker':undefined)
      }
    },
  })
}

function elements(tree) {
  const list=[], stack=[tree]
  while (stack.length) {
    const node = stack.pop()
    if (node.tagName) list.push({tag:node.tagName, attrs:Object.fromEntries(node.attrs.map(a=>[a.name,a.value])),
      text:node.childNodes?.map(child=>child.value??'').join('')??''})
    if (node.childNodes) for (let i=node.childNodes.length;i--;) stack.push(node.childNodes[i])
    if (node.content) stack.push(node.content)
  }
  return list
}

function checkedURL(index,ref,base) {
  check(!/[\\\x00-\x1f\x7f]/.test(ref) && !/%(?:2f|5c|00|2e)/i.test(ref.split(/[?#]/)[0]),
    'ambiguous resource URL')
  const url = new URL(ref,base)
  check(url.origin===index.origin && !url.username && !url.password && url.pathname.startsWith(index.mount),
    'dependency outside approved mount '+url.origin)
  return url
}

const rels = new Set(['stylesheet','modulepreload','preload','icon','manifest','apple-touch-icon'])
const destinations = {
  script:['text/javascript'], worker:['text/javascript'],style:['text/css'],json:['application/json'],
  document:['text/html'],font:['font/'],image:['image/'],manifest:['application/manifest+json','application/json'],
}
const urlName = s=>/^(?:\.\.?\/|\/|[a-z][a-z\d+.-]*:)/i.test(s)
function resolveImport(index,name,base,imports) {
  const key=urlName(name)?checkedURL(index,name,base).href:name
  if (imports.has(key)) return imports.get(key)
  const prefix = [...imports.keys()].filter(k=>k.endsWith('/') && key.startsWith(k))
    .sort((a,b)=>b.length-a.length)[0]
  if (prefix) {
    const matched=imports.get(prefix)
    const absolute=checkedURL(index,key.slice(prefix.length),matched).href
    check(absolute.startsWith(matched),'module path escapes mapped prefix')
    return absolute
  }
  check(urlName(name),'unmapped module '+name)
  return key
}
function installMap(index,body,base) {
  const map=JSON.parse(body), imports=new Map()
  check(map && typeof map==='object' && !Array.isArray(map) && Object.keys(map).every(k=>k==='imports') &&
    map.imports && typeof map.imports==='object' && !Array.isArray(map.imports),
    'unsupported scoped or malformed import map')
  for (const [name,to] of Object.entries(map.imports)) {
    check(name && typeof to==='string' && urlName(to),'invalid import map')
    const key=urlName(name)?checkedURL(index,name,base).href:name
    const target=checkedURL(index,to,base).href
    check(!imports.has(key) && (!key.endsWith('/') || target.endsWith('/')),'ambiguous import map')
    imports.set(key,target)
  }
  return imports
}

export function dependencies(index,contents,explicit=[]) {
  const found = new Set(), queries = new Map(), seen = new Set(), queue = []
  const entryURL=fileURL(index,index.entry)
  const emptyMap=new Map()
  let inlineBytes=0
  function schedule(entry) {
    check(queue.length<limits.files*4,'excessive document contexts')
    queue.push(entry)
  }
  function enqueue(path,query,kind,doc,base,imports) {
    check(contents.has(path),'missing required resource '+path)
    const mime=mimeFor(path).split(';')[0]
    if (Object.hasOwn(destinations,kind)) {
      check(destinations[kind].some(v=>v.endsWith('/')?mime.startsWith(v):mime===v),
        'MIME mismatch for '+kind+' at '+path)
    }
    if (!queries.has(path)) queries.set(path,new Set(['']))
    queries.get(path).add(query)
    found.add(path)
    if (kind==='worker' || mime==='text/html') {
      doc=base=fileURL(index,path)
      imports=emptyMap
    }
    // A JSON document may be referenced as data and again as a linked
    // web app manifest. Only the latter has icon discovery semantics.
    const manifest=kind==='manifest' || mime==='application/manifest+json'
    const context=JSON.stringify([path,doc,base,imports===emptyMap,manifest])
    if (!seen.has(context)) {
      seen.add(context)
      schedule({path,doc,base,imports,manifest})
    }
  }
  enqueue(index.entry,'','document',entryURL,entryURL,emptyMap)
  let extra=0
  for (let i=0; i<queue.length || extra<explicit.length;) {
    if (i===queue.length) {
      const path=pathKey(explicit[extra++])
      if (!found.has(path)) enqueue(path,'',null,entryURL,entryURL,emptyMap)
      continue
    }
    const {path,doc,base:documentBase,imports:inherited,manifest,srcdoc}=queue[i++]
    const type = srcdoc===undefined ? mimeFor(path).split(';')[0] : 'text/html'
    if (!manifest && !['text/html','text/javascript','text/css','image/svg+xml'].includes(type)) continue
    const text = srcdoc ?? utf8.decode(contents.get(path))
    let base = srcdoc===undefined ? fileURL(index,path) : documentBase
    let imports=inherited
    let effectiveBase = documentBase
    function add(raw,kind,relative=base,executionBase=effectiveBase) {
      if (raw==null) return
      const ref=raw.trim()
      if (!ref || ref.startsWith('#') || /^data:/i.test(ref)) return
      const url = checkedURL(index,ref,relative)
      const key = pathKey(decodeURIComponent(url.pathname.slice(index.mount.length)))
      enqueue(key,url.search,kind,doc,executionBase,imports)
    }
    const resolve = name=>resolveImport(index,name,base,imports)
    // Module imports and import.meta.url retain the script URL. Plain
    // Worker strings use the calling document's base at execution time.
    const inspectScript = (source,executionBase)=>script(source,
      (raw,kind)=>add(raw,kind,base,executionBase),resolve,
      (raw,kind)=>add(raw,kind,executionBase,executionBase))
    if (type==='text/css') style(text,add)
    else if (type==='text/javascript') inspectScript(text,documentBase)
    else if (manifest) {
      const app=JSON.parse(text)
      const image = item=>add(item.src,'image')
      for (const icon of app.icons??[]) image(icon)
      for (const shot of app.screenshots??[]) image(shot)
      for (const entry of [...app.shortcuts??[], ...app.file_handlers??[]]) {
        for (const icon of entry.icons??[]) image(icon)
      }
    } else {
      let sawMap=false, sawScript=false
      const nodes=elements(html(text))
      const firstBase=nodes.find(node=>node.tag==='base' && node.attrs.href!==undefined)
      const finalBase=firstBase ? checkedURL(index,firstBase.attrs.href,base).href : base
      // Discover the resource against the base in effect at its tag. Only
      // a script scheduled after parsing sees a later base when it runs.
      for (const node of nodes) {
        const {tag,attrs:a,text:body}=node
        if (node===firstBase) base=effectiveBase=finalBase
        if (a.style) style(a.style,add,'declarationList')
        if (tag==='style') style(body,add)
        if (tag==='script') {
          const scriptType=(a.type??'').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g,'').toLowerCase()
          if (scriptType==='importmap') {
            check(!sawMap && !sawScript && !a.src,'late or multiple import maps need a bundled entry')
            imports=installMap(index,body,base)
            sawMap=true
          } else if (!scriptType || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(scriptType)) {
            sawScript=true
            const external=a.src??a.href
            const deferred=a.async===undefined &&
              (scriptType==='module' || (external!==undefined && a.defer!==undefined))
            const executionBase=deferred ? finalBase : base
            if (external!==undefined) add(external,'script',base,executionBase)
            else inspectScript(body,executionBase)
          }
        }
        if (tag==='link') {
          const related=a.rel?.toLowerCase().split(/\s+/).filter(r=>rels.has(r))??[]
          if (related.length) add(a.href,related.includes('stylesheet')?'style':
            related.includes('modulepreload')?'script':related.includes('manifest')?'manifest':
            related.some(r=>r.endsWith('icon'))?'image':a.as,base,
            related.includes('modulepreload') ? finalBase : base)
        }
        if (tag==='img' || tag==='input' && a.type?.toLowerCase()==='image') add(a.src,'image')
        if (tag==='iframe') {
          if (a.srcdoc===undefined) add(a.src,'document')
          else {
            // parse5 has decoded one HTML attribute layer. Each inline
            // document gets its own base, import map and graph identity.
            inlineBytes+=Buffer.byteLength(a.srcdoc)
            check(inlineBytes<=limits.payload,'excessive inline document data')
            schedule({doc:queue.length,base,imports:emptyMap,srcdoc:a.srcdoc})
          }
        }
        if (['video','audio','source','track','embed'].includes(tag)) add(a.src)
        if (tag==='object') add(a.data)
        if (tag==='video') add(a.poster,'image')
        if (tag==='image' || tag==='use') add(a.href,'image')
        if (a.srcset || a.imagesrcset) {
          for (const item of srcset(a.srcset??a.imagesrcset)) add(item.url,'image')
        }
      }
    }
  }
  return {firstScreen:[...found].sort(byteOrder), queries}
}
