(function installStorage(service){
  'use strict'
  const {call,absolute,encoded,decoded,parse,stringify,Blob,blobBytes}=service
  const later=fn=>setTimeout(fn,0)
  const k=(area,op,key,value,revision)=>call('kv',{area,op,key,value,revision})
  const exception=name=>new DOMException(name,name)
  const storageAreas=new WeakMap()
  class Storage {
    get length(){return k(storageAreas.get(this),'keys').length}
    key(index){return k(storageAreas.get(this),'keys')[Number(index)>>>0]??null}
    getItem(key){return k(storageAreas.get(this),'get',String(key))}
    setItem(key,value){k(storageAreas.get(this),'set',String(key),String(value))}
    removeItem(key){k(storageAreas.get(this),'set',String(key))}
    clear(){k(storageAreas.get(this),'clear')}
  }
  function storage(area){
    const object=new Storage()
    const proxy=new Proxy(object,{
      get(target,name,receiver){
        if(typeof name!=='string'||Reflect.has(target,name))return Reflect.get(target,name,receiver)
        return target.getItem(name)??undefined
      },
      set(target,name,value){if(typeof name==='string')target.setItem(name,value);else Reflect.set(target,name,value);return true},
      deleteProperty(target,name){if(typeof name!=='string')return Reflect.deleteProperty(target,name);target.removeItem(name);return true},
      ownKeys(target){return [...Reflect.ownKeys(target),...k(area,'keys')]},
      has(target,name){return Reflect.has(target,name)||(typeof name==='string'&&target.getItem(name)!==null)},
      getOwnPropertyDescriptor(target,name){
        if(typeof name==='string'){
          const value=target.getItem(name)
          if(value!==null)return {configurable:true,writable:true,enumerable:true,value}
        }
        return Reflect.getOwnPropertyDescriptor(target,name)
      }
    })
    storageAreas.set(object,area);storageAreas.set(proxy,area)
    Object.defineProperty(globalThis,area+'Storage',{configurable:true,get(){
      k(area,'revision')
      return proxy
    }})
  }
  const requestTransactions=new WeakMap()
  function emit(target,type,data={}){
    const event=Object.assign(new Event(type,{cancelable:type==='error'}),data)
    // Only requests have an owner. Handler code can shadow any public
    // property, so determine ownership before invoking application code.
    const owner=requestTransactions.get(target)
    let failed=false
    try {
      target.dispatchEvent(event)
      failed=service.listenerThrew?.(event)
      const handler=target['on'+type]
      if(typeof handler==='function')handler.call(target,event)
    } catch(error) {
      failed=true
      service.report(error)
    }
    // DOM dispatch already reported listener exceptions. They have the
    // same rollback semantics as exceptions from handler properties.
    if(failed&&owner&&!owner._done){
      owner._aborted=true
      owner.error=exception('AbortError')
    }
    return event
  }
  class IDBRequest extends EventTarget {
    constructor(source=null,transaction=null){
      super();this.source=source;requestTransactions.set(this,transaction);this.readyState='pending'
      this.result=undefined;this.error=null
    }
    get transaction(){return requestTransactions.get(this)}
    _done(result){this.result=result;this.readyState='done';emit(this,'success')}
    _fail(error){this.error=error;this.readyState='done';return emit(this,'error').defaultPrevented}
  }
  class IDBOpenDBRequest extends IDBRequest{}
  function names(items){
    const list=items.slice().sort()
    Object.defineProperties(list,{contains:{value:name=>list.includes(String(name))},item:{value:i=>list[i]??null}})
    return list
  }
  function keyType(v){
    if(typeof v==='number'&&!Number.isNaN(v))return 1
    if(v instanceof Date&&Number.isFinite(+v))return 2
    if(typeof v==='string')return 3
    if(v instanceof ArrayBuffer||ArrayBuffer.isView(v))return 4
    if(Array.isArray(v))return 5
    throw exception('DataError')
  }
  function copyKey(key,seen=new Set()){
    switch(keyType(key)){
      case 2:return new Date(+key)
      case 4:return key instanceof ArrayBuffer?key.slice(0):new Uint8Array(key.buffer,key.byteOffset,key.byteLength).slice().buffer
      case 5:{
        if(seen.has(key))throw exception('DataError')
        seen.add(key)
        const result=[]
        for(let i=0;i<key.length;i++){
          if(!Object.hasOwn(key,i))throw exception('DataError')
          result.push(copyKey(key[i],seen))
        }
        seen.delete(key)
        return result
      }
      default:return key
    }
  }
  function keyOf(key){
    switch(keyType(key)){
      case 1:return Number.isFinite(key)?stringify(key):'n'+key
      case 2:return 'd'+(+key)
      case 3:return stringify(key)
      case 4:return 'b'+encoded(new Uint8Array(key))
      case 5:return 'a'+stringify(key.map(keyOf))
    }
  }
  function compare(a,b){
    const left=keyType(a),right=keyType(b)
    if(left!==right)return left<right?-1:1
    if(left===4){a=new Uint8Array(a);b=new Uint8Array(b)}
    if(left>=4){
      for(let i=0;i<Math.min(a.length,b.length);i++){
        const diff=compare(a[i],b[i])
        if(diff)return diff
      }
      return Math.sign(a.length-b.length)
    }
    return a<b?-1:a>b?1:0
  }
  const ranges=new WeakMap()
  class IDBKeyRange{
    constructor(token,lower,upper,lowerOpen,upperOpen){
      if(token!==ranges)throw new TypeError('Illegal constructor')
      if(lower!==undefined&&upper!==undefined){
        const order=compare(lower,upper)
        if(order>0||(order===0&&(lowerOpen||upperOpen)))throw exception('DataError')
      }
      ranges.set(this,{lower,upper,lowerOpen:!!lowerOpen,upperOpen:!!upperOpen})
    }
    static only(key){const v=copyKey(key);return new IDBKeyRange(ranges,v,v,false,false)}
    static lowerBound(key,open=false){return new IDBKeyRange(ranges,copyKey(key),undefined,open,true)}
    static upperBound(key,open=false){return new IDBKeyRange(ranges,undefined,copyKey(key),true,open)}
    static bound(a,b,lo=false,hi=false){return new IDBKeyRange(ranges,copyKey(a),copyKey(b),lo,hi)}
    get lower(){const value=ranges.get(this).lower;return value===undefined?undefined:copyKey(value)}
    get upper(){const value=ranges.get(this).upper;return value===undefined?undefined:copyKey(value)}
    get lowerOpen(){return ranges.get(this).lowerOpen}
    get upperOpen(){return ranges.get(this).upperOpen}
    includes(key){return within(ranges.get(this),copyKey(key))}
  }
  function within({lower,upper,lowerOpen,upperOpen},key){
    return (lower===undefined||compare(lower,key)<Number(!lowerOpen))&&
      (upper===undefined||compare(key,upper)<Number(!upperOpen))
  }
  function selection(query,all=false){
    if(all&&query==null)return ()=>true
    const range=ranges.get(query)??ranges.get(IDBKeyRange.only(query))
    return key=>within(range,key)
  }
  function rows(store,matches){
    return Object.values(store.rows).map(row=>({key:unpack(row.key),data:row.data}))
      .filter(row=>matches(row.key)).sort((a,b)=>compare(a.key,b.key))
  }
  // Structured data is an explicitly typed graph. No JS source or executable
  // QuickJS bytecode is read back from storage.
  function pack(value){
    const refs=new Map(),table=[]
    function encode(v){
      if(v===null||typeof v==='string'||typeof v==='boolean')return v
      if(typeof v==='number')return Object.is(v,-0)?{n:'-0'}:Number.isFinite(v)?v:{n:String(v)}
      if(typeof v==='bigint')return {big:String(v)}
      if(v===undefined)return {undefined:true}
      if(typeof v!=='object'||v instanceof EventTarget)throw exception('DataCloneError')
      if(refs.has(v))return {ref:refs.get(v)}
      const id=table.length
      refs.set(v,id);table.push(null)
      let tag,body
      if(v instanceof Date){tag='date';body=Number.isNaN(v.getTime())?'Invalid Date':v.toISOString()}
      else if(v instanceof Blob){tag='blob';body=[v.type,encoded(blobBytes(v))]}
      else if(v instanceof Map){tag='map';body=Array.from(v,([k,d])=>[encode(k),encode(d)])}
      else if(v instanceof Set){tag='set';body=Array.from(v,encode)}
      else if(v instanceof RegExp){tag='regexp';body=[v.source,v.flags]}
      else if(ArrayBuffer.isView(v)){
        const name=v instanceof DataView?'DataView':typedName.call(v)
        if(!Object.hasOwn(types,name))throw exception('DataCloneError')
        tag='view';body=[name,encode(v.buffer),v.byteOffset,v.byteLength]
      }else if(v instanceof ArrayBuffer){
        tag='binary';body=['ArrayBuffer',encoded(new Uint8Array(v))]
      }else{
        if(typeof v.then==='function'||v instanceof WeakMap||v instanceof WeakSet)throw exception('DataCloneError')
        tag=Array.isArray(v)?'array':'object';body=Object.keys(v).map(key=>[key,encode(v[key])])
      }
      table[id]=tag==='array'?[tag,body,v.length]:[tag,body]
      return {ref:id}
    }
    const root=encode(value)
    return {root,table}
  }
  const types={Uint8Array,Uint16Array,Uint32Array,Int8Array,Int16Array,Int32Array,Float32Array,Float64Array,Uint8ClampedArray,ArrayBuffer,DataView,BigInt64Array,BigUint64Array}
  if(typeof Float16Array==='function')types.Float16Array=Float16Array
  const typedName=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),Symbol.toStringTag).get
  function unpack(graph){
    const objects=graph.table.map(([tag,b,length])=>{
      switch(tag){
        case 'map':return new Map()
        case 'set':return new Set()
        case 'date':return new Date(b)
        case 'regexp':return new RegExp(...b)
        case 'blob':return new Blob([decoded(b[1])],{type:b[0]})
        case 'binary':{
          const [name,bytes]=b,buffer=decoded(bytes).buffer
          if(!Object.hasOwn(types,name))throw exception('DataCloneError')
          return name==='ArrayBuffer'?buffer:new types[name](buffer)
        }
        case 'array':return new Array(length??0)
        default:return {}
      }
    })
    const decode=v=>{
      if(v===null||typeof v!=='object')return v
      if('ref' in v)return objects[v.ref]
      if('big' in v)return BigInt(v.big)
      if('n' in v)return Number(v.n)
    }
    // All backing stores must exist before constructing views and resolving references.
    graph.table.forEach(([tag,b],i)=>{
      if(tag!=='view')return
      const [name,ref,offset,bytes]=b
      if(!Object.hasOwn(types,name)||name==='ArrayBuffer')throw exception('DataCloneError')
      objects[i]=new types[name](decode(ref),offset,bytes/(types[name].BYTES_PER_ELEMENT??1))
    })
    graph.table.forEach(([tag,b],i)=>{
      const target=objects[i]
      if(tag==='map')for(const [key,value] of b)target.set(decode(key),decode(value))
      if(tag==='set')for(const item of b)target.add(decode(item))
      if(tag==='object'||tag==='array')for(const [key,value] of b)
        Object.defineProperty(target,key,{value:decode(value),writable:true,enumerable:true,configurable:true})
    })
    return decode(graph.root)
  }
  const read=name=>parse(k('indexed','get',name)??'null')??{version:0,stores:[]}
  const transactions=[]
  function schedule(fn){
    transactions.push(fn)
    if(transactions.length===1)later(fn)
  }
  function advance(){transactions.shift();if(transactions.length)later(transactions[0])}
  class IDBTransaction extends EventTarget {
    constructor(db,keys,mode,open){
      super();this.db=db;this.mode=mode;this.error=null;this.objectStoreNames=names(keys)
      this._queue=[];this._open=open;this._active=true;this._done=false;this._aborted=false
      if(!open)schedule(()=>this._start())
    }
    _start(){
      if(this._aborted)return this._finish()
      this._rev=k('indexed','revision')
      this._copy=read(this.db.name)
      this._next()
    }
    _next(){
      if(this._done)return
      if(this._aborted||this._queue.length===0)return this._finish()
      const [req,operation]=this._queue.shift()
      try{req._done(operation())}
      catch(error){
        if(req.readyState==='pending'){
          if(!req._fail(error)&&!this._aborted){this._aborted=true;this.error=error}
        }else{this._aborted=true;this.error=exception('AbortError')}
      }
      later(()=>this._next())
    }
    _finish(){
      if(this._done)return
      this._done=true;this._active=false
      if(!this._aborted&&this.mode!=='readonly'){
        try{k('indexed','commit',this.db.name,stringify(this._copy),this._rev)}
        catch(e){this._aborted=true;this.error=e}
      }
      try {
        if(this._open){this.db._upgrade=null;requestTransactions.set(this._open,null)}
        if(this._aborted){
          for(const [r] of this._queue)r._fail(exception('AbortError'))
          this.db._schema=read(this.db.name)
          emit(this,'abort')
          this._open?._fail(this.error??exception('AbortError'))
        }else{
          this.db._schema=this._copy
          emit(this,'complete')
          this._open?._done(this.db)
        }
      }finally{advance()}
    }
    _request(source,operation,write=false){
      if(!this._active||this._aborted)throw exception('TransactionInactiveError')
      if(write&&this.mode==='readonly')throw exception('ReadOnlyError')
      const req=new IDBRequest(source,this)
      this._queue.push([req,()=>operation(this._copy.stores.find(s=>s.name===source.name))])
      return req
    }
    objectStore(name){
      if(!this.objectStoreNames.contains(name))throw exception('NotFoundError')
      return new IDBObjectStore(this,String(name))
    }
    abort(){
      if(this._done||this._aborted)throw exception('InvalidStateError')
      this._aborted=true
    }
    commit(){if(!this._active)throw exception('InvalidStateError');this._active=false}
  }
  const missing=Symbol()
  function normalizePath(path,auto){
    if(path==null)return null
    const key=Array.isArray(path)?Array.from(path,String):String(path)
    const valid=part=>part===''||part.split('.').every(id=>/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(id))
    if(Array.isArray(key)?!key.every(valid):!valid(key))throw exception('SyntaxError')
    if(auto&&(Array.isArray(key)||key===''))throw exception('InvalidAccessError')
    return key
  }
  function extract(value,path){
    if(Array.isArray(path)){
      const keys=path.map(part=>extract(value,part))
      return keys.includes(missing)?missing:keys
    }
    if(path==='')return value
    for(const field of path.split('.')){
      if(typeof value==='string'&&field==='length')value=value.length
      else if(value!==null&&typeof value==='object'&&Object.hasOwn(value,field))value=value[field]
      else return missing
    }
    return value
  }
  // Only walk own properties of the clone. A key path can contain "__proto__".
  function injectionTarget(value,path){
    const fields=path.split('.'),last=fields.pop()
    for(const field of fields){
      if(value===null||typeof value!=='object')throw exception('DataError')
      if(!Object.hasOwn(value,field))Object.defineProperty(value,field,{value:{},enumerable:true,writable:true,configurable:true})
      value=value[field]
    }
    if(value===null||typeof value!=='object')throw exception('DataError')
    return key=>Object.defineProperty(value,last,{value:key,enumerable:true,writable:true,configurable:true})
  }
  class IDBObjectStore {
    constructor(transaction,name){this.transaction=transaction;this.name=name}
    get keyPath(){
      const path=this.transaction.db._schema.stores.find(x=>x.name===this.name).keyPath
      return Array.isArray(path)?path.slice():path
    }
    get autoIncrement(){return this.transaction.db._schema.stores.find(x=>x.name===this.name).auto}
    _put(value,key,add){
      const stored=pack(value)
      const path=this.keyPath
      let copy,inject
      if(path!==null){
        if(key!==undefined)throw exception('DataError')
        copy=unpack(stored)
        const inline=extract(copy,path)
        if(inline!==missing)key=copyKey(inline)
        else if(this.autoIncrement)inject=injectionTarget(copy,path)
        else throw exception('DataError')
      }else if(key!==undefined)key=copyKey(key)
      else if(!this.autoIncrement)throw exception('DataError')
      return this.transaction._request(this,store=>{
        let data=stored
        if(key===undefined){
          if(store.next>2**53)throw exception('ConstraintError')
          key=store.next
          store.next=key===2**53?2**54:key+1
          if(inject){inject(key);data=pack(copy)}
        }
        const index=keyOf(key)
        if(add&&Object.hasOwn(store.rows,index))throw exception('ConstraintError')
        if(store.auto&&typeof key==='number'&&key>=store.next)store.next=key>=2**53?2**54:Math.floor(key)+1
        store.rows[index]={key:pack(key),data}
        return key
      },true)
    }
    put(value,key){return this._put(value,key,false)}
    add(value,key){return this._put(value,key,true)}
    _read(query,count,mode){
      const matches=selection(query,mode!=='get'&&mode!=='getKey')
      const n=count===undefined?0:Math.trunc(+count)
      if(!(n>=0&&n<=0xffffffff))throw new TypeError('Invalid count')
      return this.transaction._request(this,s=>{
        const result=rows(s,matches)
        if(mode==='count')return result.length
        if(mode==='get')return result.length?unpack(result[0].data):undefined
        if(mode==='getKey')return result[0]?.key
        return result.slice(0,n||undefined).map(row=>mode==='keys'?row.key:unpack(row.data))
      })
    }
    get(key){return this._read(key,1,'get')}
    getKey(key){return this._read(key,1,'getKey')}
    count(query){return this._read(query,0,'count')}
    getAll(query,count){return this._read(query,count,'values')}
    getAllKeys(query,count){return this._read(query,count,'keys')}
    delete(query){
      const matches=selection(query)
      return this.transaction._request(this,s=>{
        for(const [k,row] of Object.entries(s.rows))if(matches(unpack(row.key)))delete s.rows[k]
      },true)
    }
    clear(){return this.transaction._request(this,s=>{s.rows={}},true)}
  }
  class IDBDatabase extends EventTarget {
    constructor(name,schema){super();this.name=name;this._schema=schema;this._closed=false}
    get version(){return this._schema.version}
    get objectStoreNames(){return names(this._schema.stores.map(s=>s.name))}
    createObjectStore(name,opts={}){
      if(!this._upgrade)throw exception('InvalidStateError')
      name=String(name)
      if(this.objectStoreNames.contains(name))throw exception('ConstraintError')
      const auto=!!opts?.autoIncrement,keyPath=normalizePath(opts?.keyPath,auto)
      this._schema.stores.push({name,keyPath,auto,next:1,rows:{}})
      this._upgrade.objectStoreNames=this.objectStoreNames
      return this._upgrade.objectStore(name)
    }
    deleteObjectStore(name){
      if(!this._upgrade)throw exception('InvalidStateError')
      if(!this.objectStoreNames.contains(name))throw exception('NotFoundError')
      this._schema.stores=this._schema.stores.filter(s=>s.name!==String(name))
      this._upgrade.objectStoreNames=this.objectStoreNames
    }
    transaction(keys,mode='readonly'){
      if(this._closed||this._upgrade)throw exception('InvalidStateError')
      if(!['readonly','readwrite'].includes(mode))throw new TypeError('Invalid transaction mode')
      if(typeof keys==='string')keys=[keys]
      keys=Array.from(keys,String)
      if(!keys.length)throw exception('InvalidAccessError')
      if(keys.some(n=>!this.objectStoreNames.contains(n)))throw exception('NotFoundError')
      return new IDBTransaction(this,keys,mode)
    }
    close(){this._closed=true}
  }
  class IDBFactory {
    open(name,version){
      name=String(name)
      if(version!==undefined&&(!Number.isSafeInteger(version)||version<=0))throw new TypeError('Invalid version')
      const req=new IDBOpenDBRequest()
      schedule(()=>{
        let upgrading=false
        try{
          const revision=k('indexed','revision'),schema=read(name),oldVersion=schema.version
          version??=oldVersion||1
          if(version<oldVersion){req._fail(exception('VersionError'));return}
          const db=new IDBDatabase(name,schema)
          if(version===oldVersion){req._done(db);return}
          schema.version=version
          const tx=new IDBTransaction(db,db.objectStoreNames,'versionchange',req)
          db._upgrade=tx;tx._rev=revision;tx._copy=schema;requestTransactions.set(req,tx);req.result=db;req.readyState='done'
          emit(req,'upgradeneeded',{oldVersion,newVersion:version})
          later(()=>tx._next())
          upgrading=true
        }catch(e){req._fail(e)}
        finally{if(!upgrading)advance()}
      })
      return req
    }
    deleteDatabase(name){
      const req=new IDBOpenDBRequest()
      schedule(()=>{
        try{k('indexed','set',String(name));req._done()}
        catch(e){req._fail(e)}
        finally{advance()}
      })
      return req
    }
    async databases(){return k('indexed','keys').map(name=>({name,version:read(name).version}))}
    cmp(a,b){return compare(copyKey(a),copyKey(b))}
  }

  const cacheNames=()=>k('caches','keys')
  const readCache=name=>parse(k('caches','get',name)??'[]')
  const normalize=request=>{
    const url=new URL(request.url)
    url.hash=''
    return url.href
  }
  const requestFor=input=>input instanceof Request?input:new Request(input)
  function matches(request,entry,opts={}){
    if(request.method!=='GET'&&!opts.ignoreMethod)return false
    const a=new URL(request.url),b=new URL(entry.url)
    a.hash=b.hash=''
    if(opts.ignoreSearch)a.search=b.search=''
    return a.href===b.href&&(opts.ignoreVary||entry.vary.every(([name,value])=>request.headers.get(name)===value))
  }
  function restore(entry){
    const response=new Response(entry.body===null?null:decoded(entry.body),{
      status:entry.status,statusText:entry.statusText,headers:entry.headers
    })
    response.url=entry.source
    response.redirected=entry.redirected??false
    response.type=entry.type??'default'
    return response
  }
  async function snapshot(req,response){
    if(req.method!=='GET'||!/^https?:$/.test(new URL(req.url).protocol)||response.status===206||response.status===0)
      throw new TypeError('Uncacheable response')
    const names=(response.headers.get('vary')??'').split(',').map(v=>v.trim().toLowerCase()).filter(Boolean)
    if(names.includes('*'))throw new TypeError('Wildcard vary')
    return {url:normalize(req),source:response.url,status:response.status,statusText:response.statusText,
      type:response.type,redirected:response.redirected,
      request:{headers:[...req.headers],mode:req.mode==='navigate'?'same-origin':req.mode,
        credentials:req.credentials,redirect:req.redirect,integrity:req.integrity,
        referrerPolicy:req.referrerPolicy,cache:req.cache},
      vary:names.map(k=>[k,req.headers.get(k)]),headers:[...response.headers],
      body:response.body?encoded(await response.bytes()):null}
  }
  const identities=new WeakMap()
  class Cache {
    constructor(name){identities.set(this,name)}
    async match(input,opts){return (await this.matchAll(input,opts))[0]}
    async matchAll(input,opts){
      const req=input==null?null:requestFor(input)
      return readCache(identities.get(this)).filter(e=>!req||matches(req,e,opts)).map(restore)
    }
    async keys(input,opts){
      const req=input==null?null:requestFor(input)
      return readCache(identities.get(this)).filter(e=>!req||matches(req,e,opts)).map(e=>
        new Request(e.url,e.request??{headers:e.vary.filter(([,value])=>value!==null)}))
    }
    async delete(input,opts){
      const name=identities.get(this),req=requestFor(input),old=readCache(name)
      const next=old.filter(e=>!matches(req,e,opts))
      if(next.length===old.length)return false
      k('caches','set',name,stringify(next))
      return true
    }
    async put(input,response){
      const name=identities.get(this),req=new Request(input),entry=await snapshot(req,response)
      const remaining=readCache(name).filter(e=>!matches(req,e))
      k('caches','set',name,stringify([...remaining,entry]))
    }
    async add(input){return this.addAll([input])}
    async addAll(inputs){
      const settled=await Promise.allSettled(Array.from(inputs,async input=>{
        const req=new Request(input)
        if(req.method!=='GET')throw new TypeError('Expected GET')
        const response=await fetch(req)
        if(!response.ok){await response.body?.cancel();throw new TypeError('Unsuccessful response')}
        return [req,await snapshot(req,response)]
      }))
      const failure=settled.find(item=>item.status==='rejected')
      if(failure)throw failure.reason
      const pairs=settled.map(item=>item.value)
      const name=identities.get(this)
      let next=readCache(name)
      const fresh=[]
      for(const [req,entry] of pairs){
        if(fresh.some(e=>matches(req,e)))throw exception('InvalidStateError')
        next=next.filter(e=>!matches(req,e));fresh.push(entry)
      }
      k('caches','set',name,stringify([...next,...fresh]))
    }
  }
  class CacheStorage {
    async open(name){
      name=String(name)
      if(!cacheNames().includes(name))k('caches','set',name,'[]')
      return new Cache(name)
    }
    async match(input,opts={}){
      for(const name of cacheNames()){
        if(opts.cacheName!=null&&opts.cacheName!==name)continue
        const found=await new Cache(name).match(input,opts)
        if(found)return found
      }
    }
    async has(name){return cacheNames().includes(String(name))}
    async delete(name){
      name=String(name)
      if(!cacheNames().includes(name))return false
      k('caches','set',name)
      return true
    }
    async keys(){return cacheNames()}
  }
  const indexedDB=new IDBFactory(),caches=new CacheStorage()
  Object.assign(globalThis,{Storage,IDBKeyRange,IDBRequest,IDBOpenDBRequest,IDBDatabase,IDBObjectStore,
    IDBTransaction,IDBFactory,CacheStorage,Cache})
  for(const [name,obj] of Object.entries({indexedDB,caches}))Object.defineProperty(globalThis,name,{
    configurable:true,get(){k(name==='indexedDB'?'indexed':'caches','revision');return obj}
  })
  if(!service.worker){storage('local');storage('session')}
})
