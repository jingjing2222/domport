(function installFetch(service) {
  'use strict'
  const {call,requests,absolute,parse,stringify}=service
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  function encoded(bytes) {
    let value=''
    for(let i=0;i<bytes.length;i+=3){
      const triple=(bytes[i]<<16)|(bytes[i+1]<<8)|bytes[i+2]
      value+=alphabet[triple>>18]+alphabet[triple>>12&63]+
        (i+1<bytes.length?alphabet[triple>>6&63]:'=')+(i+2<bytes.length?alphabet[triple&63]:'=')
    }
    return value
  }
  function decoded(value) {
    let text=String(value).replace(/[\t\n\f\r ]/g,'')
    if(text.length%4===0)text=text.replace(/={1,2}$/,'')
    if(text.length%4===1||/[^a-zA-Z0-9+/]/.test(text))throw new DOMException('Invalid base64','InvalidCharacterError')
    const bytes=new Uint8Array(Math.floor(text.length*6/8))
    let bits=0,word=0,index=0
    for(const ch of text){
      word=word<<6|alphabet.indexOf(ch); bits+=6
      if(bits>=8){bits-=8;bytes[index++]=word>>bits}
    }
    return bytes
  }
  function binary(bytes){
    let str=''
    for(let i=0;i<bytes.length;i+=8192)str+=String.fromCharCode(...bytes.subarray(i,i+8192))
    return str
  }
  function btoa(value){
    value=String(value)
    if(/[^\x00-\xff]/.test(value))throw new DOMException('Latin-1 required','InvalidCharacterError')
    return encoded(Uint8Array.from(value,c=>c.charCodeAt(0)))
  }
  const atob=value=>binary(decoded(value))
  const raw=value=>value instanceof ArrayBuffer?new Uint8Array(value):new Uint8Array(value.buffer,value.byteOffset,value.byteLength)
  class TextEncoder {
    get encoding(){return 'utf-8'}
    encode(value=''){
      const s=String(value)
      const buffer=new Uint8Array(s.length*3)
      const result=this.encodeInto(s,buffer)
      return buffer.slice(0,result.written)
    }
    encodeInto(value,dest){
      let written=0,read=0
      for(const char of String(value)){
        let n=char.codePointAt(0)
        if(n>=0xd800&&n<=0xdfff)n=0xfffd
        const count=n<128?1:n<2048?2:n<65536?3:4
        if(written+count>dest.length)break
        read+=char.length
        if(count===1)dest[written++]=n
        else{
          dest[written++]=[0,0,192,224,240][count]|n>>((count-1)*6)
          for(let j=count-2;j>=0;--j)dest[written++]=128|n>>(j*6)&63
        }
      }
      return {written,read}
    }
  }
  const concat=parts=>{
    const bytes=new Uint8Array(parts.reduce((n,p)=>n+p.length,0))
    let i=0
    for(const p of parts){bytes.set(p,i);i+=p.length}
    return bytes
  }
  class TextDecoder {
    constructor(label='utf-8',options={}){
      if (!/^(utf-?8|unicode-1-1-utf-8)$/i.test(String(label).trim())) throw new RangeError('Unsupported encoding')
      this.encoding='utf-8'; this.fatal=!!options.fatal; this.ignoreBOM=!!options.ignoreBOM
      this.pending=new Uint8Array(); this.first=true
    }
    decode(input=new Uint8Array(),{stream=false}={}){
      const bytes=this.pending.length?concat([this.pending,raw(input)]):raw(input)
      this.pending=new Uint8Array()
      let value=''
      const invalid=()=>{if(this.fatal)throw new TypeError('Invalid UTF-8');return '\ufffd'}
      for(let i=0;i<bytes.length;){
        const start=i, b=bytes[i++]
        let n=b<128?0:b>=194&&b<224?1:b>=224&&b<240?2:b>=240&&b<245?3:-1
        let cp=n>0?b&(127>>(n+1)):b
        let lo=b===224?160:b===240?144:128, hi=b===237?159:b===244?143:191
        while(n>0&&i<bytes.length&&bytes[i]>=lo&&bytes[i]<=hi){
          cp=(cp<<6)|(bytes[i++]&63);lo=128;hi=191;--n
        }
        if(n>0&&stream&&i===bytes.length){this.pending=bytes.slice(start);break}
        if(n!==0)value+=invalid()
        else if(!this.first||this.ignoreBOM||cp!==0xfeff)value+=String.fromCodePoint(cp)
        this.first=false
      }
      if(!stream)this.first=true
      return value
    }
  }
  const utf8=s=>new TextEncoder().encode(s)
  const asText=bytes=>new TextDecoder().decode(bytes)
  const list=new WeakMap(), immutable=new WeakSet()
  function nameOf(name) {
    const key=String(name).toLowerCase()
    if(!/^[!#$%&'*+.^_\x60|~0-9a-z-]+$/.test(key))throw new TypeError('Invalid header name')
    return key
  }
  function valueOfHeader(value){
    value=String(value)
    if(/[\0\r\n]|[^\x00-\xff]/.test(value))throw new TypeError('Invalid header value')
    return value.replace(/^[ \t]+|[ \t]+$/g,'')
  }
  function writable(h){if(immutable.has(h))throw new TypeError('Immutable headers')}
  class Headers {
    constructor(init){
      list.set(this,new Map())
      if(init!=null){
        for(const pair of typeof init[Symbol.iterator]==='function'?init:Object.entries(init)){
          const tuple=Array.from(pair)
          if(tuple.length!==2)throw new TypeError('Invalid pair')
          this.append(...tuple)
        }
      }
    }
    get(name){return list.get(this).get(nameOf(name))?.join(', ')??null}
    getSetCookie(){return list.get(this).get('set-cookie')?.slice()??[]}
    has(name){return list.get(this).has(nameOf(name))}
    delete(name){writable(this);list.get(this).delete(nameOf(name))}
    set(name,value){writable(this);list.get(this).set(nameOf(name),[valueOfHeader(value)])}
    append(name,value){
      writable(this)
      const map=list.get(this),k=nameOf(name),v=valueOfHeader(value)
      if(map.has(k))map.get(k).push(v);else map.set(k,[v])
    }
    *entries(){
      for (const key of [...list.get(this).keys()].sort()){
        if(key==='set-cookie'){for(const v of this.getSetCookie())yield [key,v]}
        else yield [key,this.get(key)]
      }
    }
    [Symbol.iterator](){return this.entries()}
    *keys(){for(const [k] of this)yield k}
    *values(){for(const [,v] of this)yield v}
    forEach(fn,receiver){for(const [k,v] of this)fn.call(receiver,v,k,this)}
  }

  const streams=new WeakMap()
  class ReadableStream {
    constructor(source={}){
      const s={queue:[],pending:[],source,ended:false,read:false,locked:false}
      streams.set(this,s)
      const controller=s.controller={
        get desiredSize(){return 1-s.queue.length},
        enqueue(value){
          if(s.ended)throw new TypeError('Stream closed')
          if(s.pending.length)s.pending.shift().resolve({value,done:false})
          else s.queue.push(value)
        },
        close(){
          if(s.ended)return
          s.ended=true
          for(const p of s.pending.splice(0))p.resolve({done:true,value:undefined})
        },
        error(e){
          if(s.ended)return
          s.ended=true;s.failure=e;s.queue.length=0
          for(const p of s.pending.splice(0))p.reject(e)
        }
      }
      Promise.resolve(source.start?.(controller)).catch(controller.error)
    }
    get locked(){return streams.get(this).locked}
    getReader(){
      const s=streams.get(this)
      if(s.locked)throw new TypeError('Stream locked')
      s.locked=true
      let released=false
      const stream=this
      return {
        async read(){
          if(released)throw new TypeError('Reader released')
          s.read=true
          if(s.failure)throw s.failure
          if(s.queue.length)return {done:false,value:s.queue.shift()}
          if(s.ended)return {done:true,value:undefined}
          return new Promise((resolve,reject)=>{
            s.pending.push({resolve,reject})
            Promise.resolve(s.source.pull?.(s.controller)).catch(s.controller.error)
          })
        },
        async cancel(reason){
          if(released)throw new TypeError('Reader released')
          return cancelStream(stream,reason)
        },
        releaseLock(){
          if(released)return
          for(const p of s.pending.splice(0))p.reject(new TypeError('Reader released'))
          released=true;s.locked=false
        }
      }
    }
    async cancel(reason){if(this.locked)throw new TypeError('Locked');return cancelStream(this,reason)}
    tee(){
      const reader=this.getReader()
      const channels=[]
      const make=index=>new ReadableStream({
        start(c){channels[index]=c},
        cancel(){channels[index]=null;if(!channels[1-index])return reader.cancel()}
      })
      const out=[make(0),make(1)]
      ;(async()=>{
        try{
          for(;;){
            const {value,done}=await reader.read()
            if(done){for(const c of channels)c?.close();break}
            for(const c of channels)c?.enqueue(value?.slice?.()??value)
          }
        }catch(e){for(const c of channels)c?.error(e)}
      })()
      return out
    }
    async *[Symbol.asyncIterator](){
      const reader=this.getReader()
      try{for(;;){const part=await reader.read();if(part.done)return;yield part.value}}
      finally{reader.releaseLock()}
    }
  }
  async function cancelStream(stream,reason){
    const s=streams.get(stream)
    s.read=true;s.queue.length=0
    if(s.failure)throw s.failure
    if(s.ended)return
    s.controller.close()
    await s.source.cancel?.(reason)
  }
  const streamOf=bytes=>new ReadableStream({start(c){if(bytes.length)c.enqueue(bytes);c.close()}})
  const blobs=new WeakMap()
  class Blob {
    constructor(parts=[],options={}){
      const bytes=concat(Array.from(parts,p=>blobs.has(p)?blobs.get(p):
        ArrayBuffer.isView(p)||p instanceof ArrayBuffer?raw(p):utf8(String(p))))
      blobs.set(this,bytes)
      this.size=bytes.length;this.type=String(options.type??'').toLowerCase()
    }
    async bytes(){return blobs.get(this).slice()}
    async arrayBuffer(){return (await this.bytes()).buffer}
    async text(){return asText(blobs.get(this))}
    stream(){return streamOf(blobs.get(this).slice())}
    slice(start,end,type){return new Blob([blobs.get(this).slice(start,end)],{type})}
  }
  const forms=new WeakMap()
  class FormData {
    constructor(form){
      forms.set(this,[])
      if(form)for(const input of form.querySelectorAll('input,textarea,select')){
        const name=input.getAttribute('name')
        if(!name||input.disabled||/^(submit|button|reset|image)$/i.test(input.type)||
           (/^(checkbox|radio)$/i.test(input.type)&&!input.checked))continue
        this.append(name,input.value??'')
      }
    }
    append(name,value,filename){forms.get(this).push([String(name),blobs.has(value)?value:String(value),String(filename??'blob')])}
    set(name,value,filename){this.delete(name);this.append(name,value,filename)}
    delete(name){forms.set(this,forms.get(this).filter(x=>x[0]!==String(name)))}
    get(name){return this.getAll(name)[0]??null}
    getAll(name){return forms.get(this).filter(x=>x[0]===String(name)).map(x=>x[1])}
    has(name){return this.getAll(name).length>0}
    *entries(){for(const [k,v] of forms.get(this))yield [k,v]}
    *keys(){for(const [k] of this)yield k}
    *values(){for(const [,v] of this)yield v}
    [Symbol.iterator](){return this.entries()}
    forEach(fn,receiver){for(const [k,v] of this)fn.call(receiver,v,k,this)}
  }

  function extract(value,headers){
    let type='',bytes
    if(value==null)return null
    if(value instanceof ReadableStream)return value
    if(blobs.has(value)){bytes=blobs.get(value).slice();type=value.type}
    else if(value instanceof URLSearchParams){bytes=utf8(String(value));type='application/x-www-form-urlencoded;charset=UTF-8'}
    else if(forms.has(value)){
      const boundary='----domport'+Math.random().toString(36).slice(2)+Date.now()
      const escape=v=>v.replace(/\r/g,'%0D').replace(/\n/g,'%0A').replace(/"/g,'%22')
      type='multipart/form-data; boundary='+boundary
      const data=[]
      for(const [name,part,file] of forms.get(value)){
        const start='--'+boundary+'\r\nContent-Disposition: form-data; name="'+escape(name)+'"'
        if(blobs.has(part)){
          data.push(utf8(start+'; filename="'+escape(file)+'"\r\nContent-Type: '+(part.type||'application/octet-stream')+'\r\n\r\n'))
          data.push(blobs.get(part))
        }else data.push(utf8(start+'\r\n\r\n'+part))
        data.push(utf8('\r\n'))
      }
      data.push(utf8('--'+boundary+'--\r\n'))
      bytes=concat(data)
    }else if(ArrayBuffer.isView(value)||value instanceof ArrayBuffer)bytes=raw(value).slice()
    else{bytes=utf8(String(value));type='text/plain;charset=UTF-8'}
    if(type&&!headers.has('content-type'))headers.set('content-type',type)
    return streamOf(bytes)
  }
  const bodies=new WeakMap()
  async function consume(subject,signal){
    const body=subject.body
    if(!body)return new Uint8Array()
    if(body.locked||subject.bodyUsed)throw new TypeError('Used body')
    const reader=body.getReader(),parts=[]
    // Cancellation closes pending reads immediately. User-provided
    // underlying cancellation work may reject or never finish.
    const abort=()=>{reader.cancel(signal.reason).catch(()=>{})}
    signal?.addEventListener('abort',abort,{once:true})
    try{
      for(;;){
        const {done,value}=await reader.read()
        signal?.throwIfAborted()
        if(done)return concat(parts)
        if(!(value instanceof Uint8Array))throw new TypeError('Byte stream expected')
        parts.push(value)
      }
    }finally{
      signal?.removeEventListener('abort',abort)
      reader.releaseLock()
    }
  }
  class Body {
    get body(){return bodies.get(this)}
    get bodyUsed(){return !!streams.get(this.body)?.read}
    async bytes(){return consume(this)}
    async arrayBuffer(){return (await this.bytes()).buffer}
    async text(){return asText(await this.bytes())}
    async json(){return parse(await this.text())}
    async blob(){return new Blob([await this.bytes()],{type:this.headers.get('content-type')??''})}
    async formData(){
      if(!/^application\/x-www-form-urlencoded\b/i.test(this.headers.get('content-type')))throw new TypeError('Unsupported form encoding')
      const data=new FormData()
      for(const [k,v] of new URLSearchParams(await this.text()))data.append(k,v)
      return data
    }
  }
  function cloneBody(source,clone){
    if(source.bodyUsed||source.body?.locked)throw new TypeError('Used body')
    if(!source.body){bodies.set(clone,null);return clone}
    const [a,b]=source.body.tee()
    bodies.set(source,a);bodies.set(clone,b)
    return clone
  }
  function methodName(value){
    const m=String(value)
    nameOf(m)
    if(/^(TRACE|CONNECT|TRACK)$/i.test(m))throw new TypeError('Forbidden method')
    return /^(get|put|delete|options|post|head)$/i.test(m)?m.toUpperCase():m
  }
  class Request extends Body {
    constructor(input,init={}){
      super()
      const old=input instanceof Request?input:null
      const url=new URL(absolute(old?old.url:input))
      if(url.username||url.password)throw new TypeError('URL credentials')
      this.url=url.href
      this.method=methodName(init.method??old?.method??'GET')
      this.headers=new Headers(init.headers??old?.headers)
      // A FetchEvent exposes 'navigate', but a script-created network
      // request must stay in the worker's origin and cannot navigate.
      this.mode=init.mode??(old?.mode==='navigate'?'same-origin':old?.mode)??'cors'
      if(!['same-origin','cors','no-cors'].includes(this.mode))throw new TypeError('Invalid request mode')
      if(this.mode==='no-cors'&&!['GET','HEAD','POST'].includes(this.method))throw new TypeError('Invalid no-cors method')
      this.credentials=init.credentials??old?.credentials??'same-origin'
      this.redirect=init.redirect??old?.redirect??'follow'
      this.cache=init.cache??old?.cache??'default'
      if(!['include','omit','same-origin'].includes(this.credentials)||
         !['follow','error','manual'].includes(this.redirect)||
         !['default','no-store','reload','no-cache','force-cache','only-if-cached'].includes(this.cache)||
         (this.cache==='only-if-cached'&&this.mode!=='same-origin'))throw new TypeError('Invalid request options')
      this.integrity=String(init.integrity??old?.integrity??'')
      this.referrerPolicy=init.referrerPolicy??old?.referrerPolicy??''
      this.signal=init.signal??old?.signal??new AbortController().signal
      if(!(this.signal instanceof AbortSignal))throw new TypeError('AbortSignal expected')
      if((init.body!=null||old?.body)&&(this.method==='GET'||this.method==='HEAD'))throw new TypeError('Body not allowed')
      if(init.body!=null||!old)bodies.set(this,extract(init.body,this.headers))
      else{
        if(old.bodyUsed||old.body?.locked)throw new TypeError('Used body')
        bodies.set(this,old.body)
      }
    }
    clone(){
      const other=new Request(this)
      other.mode=this.mode
      other.destination=this.destination
      return cloneBody(this,other)
    }
  }
  const reason=status=>({200:'OK',201:'Created',202:'Accepted',204:'No Content',301:'Moved Permanently',302:'Found',
    304:'Not Modified',400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',500:'Internal Server Error'})[status]??''
  class Response extends Body {
    constructor(body=null,options={}){
      super()
      this.status=Number(options.status??200)
      if(this.status<200||this.status>599||!Number.isInteger(this.status))throw new RangeError('Invalid status')
      if(body!=null&&[204,205,304].includes(this.status))throw new TypeError('No body allowed')
      this.statusText=String(options.statusText??'')
      if(/[\r\n]/.test(this.statusText))throw new TypeError('Invalid status text')
      this.headers=new Headers(options.headers)
      this.url='';this.type='default';this.redirected=false
      bodies.set(this,extract(body,this.headers))
    }
    get ok(){return this.status>=200&&this.status<300}
    static error(){return Object.assign(new Response(),{type:'error',status:0})}
    static json(value,init={}){
      const headers=new Headers(init.headers)
      if(!headers.has('content-type'))headers.set('content-type','application/json')
      const text=stringify(value)
      if(text===undefined)throw new TypeError('Invalid JSON')
      return new Response(text,{...init,headers})
    }
    static redirect(url,status=302){
      if(![301,302,303,307,308].includes(status))throw new RangeError('Invalid redirect')
      return new Response(null,{status,headers:{location:absolute(url)}})
    }
    clone(){
      const clone=Object.assign(new Response(),this,{headers:new Headers(this.headers)})
      if(immutable.has(this.headers))immutable.add(clone.headers)
      return cloneBody(this,clone)
    }
  }
  const forbidden=/^(?:accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|permissions-policy|(?:proxy-|sec-).*)$/i
  const networkError=()=>new TypeError('Network request failed')
  async function request(input,init,xhr){
    const r=new Request(input,init)
    r.signal.throwIfAborted()
    const payload=r.body?encoded(await consume(r,r.signal)):''
    r.signal.throwIfAborted()
    return new Promise((resolve,reject)=>{
      let id,ctrl,closed=false
      const finish=()=>{
        if(closed)return
        closed=true;requests.delete(id)
        r.signal.removeEventListener('abort',abort)
      }
      const stop=()=>{
        if(closed)return
        finish()
        call('cancel',{id})
      }
      const abort=()=>{
        if(closed)return
        const ex=r.signal.reason
        stop();ctrl?.error(ex);reject(ex)
      }
      try{
        id=call('request',{url:r.url,method:r.method,mode:r.mode,credentials:r.credentials,redirect:r.redirect,
          referrerPolicy:r.referrerPolicy,cache:r.cache,integrity:r.integrity,body:payload,xhr,
          headers:[...r.headers].filter(([k])=>!forbidden.test(k))})
      }catch{reject(networkError());return}
      r.signal.addEventListener('abort',abort,{once:true})
      requests.set(id,(kind,p)=>{
        if(closed)return
        if(kind==='head'){
          const body=r.method==='HEAD'||[0,204,205,304].includes(p.status)?null:
            new ReadableStream({start(controller){ctrl=controller},cancel:stop})
          const response=new Response(body,{headers:p.headers,status:p.status||200,statusText:reason(p.status)})
          immutable.add(response.headers)
          response.status=p.status
          response.type=p.status===0?(r.redirect==='manual'?'opaqueredirect':'opaque'):
            new URL(p.url).origin===location.origin?'basic':'cors'
          response.url=p.url.replace(/#.*$/,'')
          response.redirected=!!p.url&&response.url!==r.url.replace(/#.*$/,'')
          resolve(response)
        }else if(kind==='data')ctrl?.enqueue(p)
        else if(kind==='end'){finish();ctrl?.close()}
        else{finish();const error=networkError();ctrl?.error(error);reject(error)}
      })
    })
  }
  async function fetch(input,init){return request(input,init,false)}
  class ProgressEvent extends Event {
    constructor(type,init={}){super(type,init);this.loaded=init.loaded??0;this.total=init.total??0;this.lengthComputable=!!init.lengthComputable}
  }
  const fire=(object,kind,loaded=0,total=0)=>{
    const event=kind==='readystatechange'?new Event(kind):new ProgressEvent(kind,{loaded,total,lengthComputable:total>0})
    object.dispatchEvent(event)
    const callback=object['on'+kind]
    if(typeof callback==='function')callback.call(object,event)
  }
  class XMLHttpRequest extends EventTarget{
    constructor(){
      super()
      this.withCredentials=false;this.timeout=0;this.responseType=''
      this.upload=new EventTarget()
      this.readyState=0;this._reset()
    }
    _reset(){
      this._headers=new Headers();this._reply=null;this._body=null;this._text=''
      this.status=0;this.statusText='';this.responseURL='';this._sent=false
    }
    _state(n){this.readyState=n;fire(this,'readystatechange')}
    open(method,url,async=true){
      if(!async)throw new DOMException('Synchronous network access is disabled','InvalidAccessError')
      this._controller?.abort();this._controller=null;clearTimeout(this._timer)
      this._reset();this._method=methodName(method);this._url=absolute(url);this._state(1)
    }
    _check(){if(this.readyState!==1||this._sent)throw new DOMException('Request not open','InvalidStateError')}
    setRequestHeader(k,v){this._check();this._headers.append(k,v)}
    overrideMimeType(type){this._mime=String(type)}
    getResponseHeader(k){return this._reply?.headers.get(k)??null}
    getAllResponseHeaders(){return this._reply?[...this._reply.headers].map(([k,v])=>k+': '+v+'\r\n').join(''):''}
    get responseText(){
      if(this.responseType!==''&&this.responseType!=='text')throw new DOMException('Non-text response','InvalidStateError')
      return this._text
    }
    get responseXML(){return null}
    get response(){return this.responseType===''||this.responseType==='text'?this._text:this._body}
    _terminate(kind){
      const ctl=this._controller
      if(!ctl)return
      this._controller=null;clearTimeout(this._timer);ctl.abort()
      this._reset();this._state(4);fire(this,kind);fire(this,'loadend')
    }
    abort(){this._terminate('abort');this.readyState=0}
    send(data=null){
      this._check()
      this._sent=true
      const ctrl=this._controller=new AbortController()
      if(this.timeout>0)this._timer=setTimeout(()=>this._terminate('timeout'),this.timeout)
      fire(this,'loadstart')
      this._run(ctrl,data).catch(()=>{if(this._controller===ctrl)this._terminate('error')})
    }
    async _run(ctrl,data){
      const method=this._method
      const res=await request(this._url,{method,body:method==='GET'||method==='HEAD'?null:data,
        credentials:this.withCredentials?'include':'same-origin',headers:this._headers,signal:ctrl.signal},true)
      if(this._controller!==ctrl)return
      this._reply=res;this.status=res.status;this.statusText=res.statusText;this.responseURL=res.url;this._state(2)
      const total=Number(res.headers.get('content-length'))||0,parts=[],decoder=new TextDecoder()
      let n=0
      if(res.body)for await(const chunk of res.body){
        if(this._controller!==ctrl)return
        n+=chunk.length
        if(this.responseType==='arraybuffer'||this.responseType==='blob')parts.push(chunk)
        else this._text+=decoder.decode(chunk,{stream:true})
        this._state(3)
        if(this._controller===ctrl)fire(this,'progress',n,total)
      }
      if(this._controller!==ctrl)return
      this._text+=decoder.decode()
      if(this.responseType==='json'){try{this._body=parse(this._text)}catch{this._body=null}}
      else if(this.responseType==='arraybuffer')this._body=concat(parts).buffer
      else if(this.responseType==='blob')this._body=new Blob(parts,{type:this._mime??res.headers.get('content-type')??''})
      this._controller=null;clearTimeout(this._timer);this._sent=false
      this._state(4);fire(this,'load',n,total);fire(this,'loadend',n,total)
    }
  }
  for (const [k,v] of Object.entries({UNSENT:0,OPENED:1,HEADERS_RECEIVED:2,LOADING:3,DONE:4})){
    for (const target of [XMLHttpRequest,XMLHttpRequest.prototype])Object.defineProperty(target,k,{value:v})
  }
  for(const k of ['loadstart','load','loadend','progress','error','abort','timeout','readystatechange'])
    XMLHttpRequest.prototype['on'+k]=null
  Object.assign(globalThis,{btoa,atob,TextEncoder,TextDecoder,Headers,Blob,FormData,Request,Response,ReadableStream,fetch,XMLHttpRequest,ProgressEvent})
  return {encoded,decoded,concat,utf8,asText,Blob,blobBytes:value=>blobs.get(value)?.slice()}
})
