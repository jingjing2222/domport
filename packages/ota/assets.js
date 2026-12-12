import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as html } from 'parse5'
import { parse as javascript } from 'acorn'
import { simple } from 'acorn-walk'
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
      if (node.type==='Url') add(node.value)
      if (node.type==='Atrule' && node.name.toLowerCase()==='import' &&
          node.prelude?.children.first?.type==='String') add(node.prelude.children.first.value)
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

// Only inspect syntax. Build output, including inline scripts and classic
// workers, is never executed in the signing process.
function script(text, add, resolve) {
  let tree
  try { tree=javascript(text,{ecmaVersion:'latest',sourceType:'module'}) }
  catch { tree=javascript(text,{ecmaVersion:'latest',sourceType:'script'}) }
  const source = node => {
    const specifier=literal(node.source)
    if (specifier!==undefined) add(resolve(specifier))
  }
  simple(tree, {
    ImportDeclaration:source, ExportNamedDeclaration:source, ExportAllDeclaration:source,
    ImportExpression:source,
    NewExpression(node) {
      if (node.callee.type!=='Identifier') return
      const path = literal(node.arguments[0]), base = node.arguments[1]
      if (path===undefined) return
      if (node.callee.name==='URL' && base?.type==='MemberExpression' &&
        base.object.type==='MetaProperty' && base.object.meta.name==='import' &&
        base.property.name==='url') add(path)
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
export function dependencies(index,contents,explicit=[]) {
  const found = new Set(), queries = new Map(), imports = new Map()
  const enqueue = (path,query='') => {
    check(contents.has(path),'missing required resource '+path)
    if (!queries.has(path)) queries.set(path,new Set(['']))
    queries.get(path).add(query)
    found.add(path)
  }
  const resolve = name => {
    if (/^(?:\.\.?\/|\/|[a-z][a-z\d+.-]*:)/i.test(name)) return name
    if (imports.has(name)) return imports.get(name)
    const prefix = [...imports.keys()].filter(k=>k.endsWith('/') && name.startsWith(k))
      .sort((a,b)=>b.length-a.length)[0]
    check(prefix,'unmapped module '+name)
    return imports.get(prefix)+name.slice(prefix.length)
  }
  enqueue(index.entry)
  for (const path of explicit) enqueue(pathKey(path))
  // Set iteration also visits newly discovered entries, without recursion or
  // looping on cycles. Everything in the build is signed, including lazy chunks.
  for (const path of found) {
    const type = mimeFor(path).split(';')[0]
    if (!['text/html','text/javascript','text/css','image/svg+xml','application/manifest+json'].includes(type)) continue
    const text = utf8.decode(contents.get(path))
    let base = fileURL(index,path)
    const add = raw => {
      if (raw==null) return
      const ref=raw.trim()
      if (!ref || ref.startsWith('#') || /^data:/i.test(ref)) return
      const url = checkedURL(index,ref,base)
      const key = pathKey(decodeURIComponent(url.pathname.slice(index.mount.length)))
      enqueue(key,url.search)
    }
    if (type==='text/css') style(text,add)
    else if (type==='text/javascript') script(text,add,resolve)
    else if (type==='application/manifest+json') {
      for (const icon of JSON.parse(text).icons??[]) add(icon.src)
    } else {
      const nodes=elements(html(text))
      const baseTag=nodes.find(n=>n.tag==='base' && n.attrs.href!==undefined)
      if (baseTag) base=checkedURL(index,baseTag.attrs.href,base).href
      for (const {tag,attrs:a,text:body} of nodes) {
        if (tag==='script' && a.type==='importmap') {
          const map=JSON.parse(body)
          check(!map.scopes,'scoped import maps need a fully bundled entry')
          for (const [name,to] of Object.entries(map.imports??{})) {
            check(typeof to==='string','invalid import map')
            imports.set(name,checkedURL(index,to,base).href)
          }
        }
      }
      for (const {tag,attrs:a,text:body} of nodes) {
        if (a.style) style(a.style,add,'declarationList')
        if (tag==='style') style(body,add)
        if (tag==='script') {
          if (a.src || a.href) add(a.src??a.href)
          else if (!a.type || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/i.test(a.type)) {
            script(body,add,resolve)
          }
        }
        if (tag==='link' && a.rel?.toLowerCase().split(/\s+/).some(r=>rels.has(r))) add(a.href)
        if (['img','video','audio','source','track','embed','iframe'].includes(tag) ||
            tag==='input' && a.type?.toLowerCase()==='image') add(a.src)
        if (tag==='object') add(a.data)
        if (tag==='video') add(a.poster)
        if (tag==='image' || tag==='use') add(a.href)
        if (a.srcset || a.imagesrcset) {
          for (const item of srcset(a.srcset??a.imagesrcset)) add(item.url)
        }
      }
    }
  }
  return {firstScreen:[...found].sort(byteOrder), queries}
}
