(function installURL(call){
  'use strict'
  const define=Object.defineProperty
  const formEncode = s => encodeURIComponent(s).replace(/%20/g,'+').replace(/[!'()~]/g,
    c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())
  function decode(s) {
    s=s.replace(/\+/g,' ')
    try {return decodeURIComponent(s)}catch {return s}
  }
  function entries(init) {
    if (typeof init === 'string') return init.replace(/^\?/,'').split('&').filter(Boolean).map(s=>{
      const i=s.indexOf('=')
      return i<0 ? [decode(s),''] : [decode(s.slice(0,i)),decode(s.slice(i+1))]
    })
    if (init != null && typeof init[Symbol.iterator] === 'function') return Array.from(init, v=>{
      const pair=Array.from(v,String)
      if(pair.length!==2)throw new TypeError('Expected name and value')
      return pair
    })
    return Object.entries(init??{}).map(([k,v])=>[k,String(v)])
  }
  const search = new WeakMap()
  class URLSearchParams {
    constructor(init='') { search.set(this,{items:entries(init)}) }
    get size(){return search.get(this).items.length}
    append(k,v){search.get(this).items.push([String(k),String(v)]); update(this)}
    delete(k,v){const list=search.get(this);list.items=list.items.filter(([name,value])=>name!==String(k)||(v!==undefined&&value!==String(v)));update(this)}
    get(k){return search.get(this).items.find(p=>p[0]===String(k))?.[1]??null}
    getAll(k){return search.get(this).items.filter(p=>p[0]===String(k)).map(p=>p[1])}
    has(k,v){return search.get(this).items.some(p=>p[0]===String(k)&&(v===undefined||p[1]===String(v)))}
    set(k,v){
      k=String(k);v=String(v)
      const list=search.get(this)
      let seen=false
      list.items=list.items.filter(p=>{if(p[0]!==k)return true;if(seen)return false;seen=true;p[1]=v;return true})
      if(!seen)list.items.push([k,v])
      update(this)
    }
    sort(){search.get(this).items.sort(([a],[b])=>a<b?-1:a>b?1:0);update(this)}
    *entries(){for(const p of search.get(this).items)yield p.slice()}
    *keys(){for(const [k] of this)yield k}
    *values(){for(const [,v] of this)yield v}
    forEach(fn,receiver){for(const [k,v] of this)fn.call(receiver,v,k,this)}
    [Symbol.iterator](){return this.entries()}
    toString(){return search.get(this).items.map(p=>p.map(formEncode).join('=')).join('&')}
  }
  function update(params){const list=search.get(params);if(list.owner)list.owner.search=params.toString()}
  const records=new WeakMap()
  function parts(url,base,key,value){
    try {return call('url',{url:String(url),base:base===undefined?undefined:String(base),key,value})}
    catch{throw new TypeError('Invalid URL')}
  }
  class URL {
    constructor(url,base) {
      if(!arguments.length)throw new TypeError('Expected a URL')
      const data=parts(url,base)
      const params=new URLSearchParams(data.search)
      search.get(params).owner=this
      records.set(this,{data,params})
    }
    static canParse(...args){return this.parse(...args)!==null}
    static parse(...args){try{return new URL(...args)}catch{return null}}
    get searchParams(){return records.get(this).params}
    toString(){return this.href}
    toJSON(){return this.href}
  }
  const fields=['href','protocol','host','hostname','port','pathname','search','hash','origin','username','password']
  for(const key of fields)define(URL.prototype,key,{
    configurable:true,enumerable:true,get(){return records.get(this).data[key]},
    set:key==='origin'?undefined:function(v){
      const u=records.get(this)
      if(key==='href')u.data=parts(v)
      else try {u.data=parts(u.data.href,undefined,key,String(v))}catch{return}
      if(key==='search'||key==='href')search.get(u.params).items=entries(u.data.search)
    }
  })
  return {URL,URLSearchParams,fields,parts}
})
