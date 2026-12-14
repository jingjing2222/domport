package dev.domport.performance

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.fonts.Font
import android.os.Handler
import android.os.Looper
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.UUID

// Only used after the measured view has closed and all timing, input and
// memory samples have been taken. This WebView has no bridge or network.
// It independently tests the actual native bytes against the original
// browser alpha mask. Changing each face's size must change that mask.
internal class FontBinding {
    private val files = mutableMapOf<String,Font>()
    private val requests = JSONArray()
    private val masks = mutableListOf<JSONObject>()
    private val faces = linkedMapOf<Pair<String,Int>,Int>()
    private val system = mutableMapOf<Pair<String,Int>,Font>()
    private val names = mutableMapOf<Pair<String,Int>,String>()

    fun register(digest: String, font: Font, downloaded:Boolean) {
        files.putIfAbsent(digest,font)
        if (!downloaded) system[digest to font.ttcIndex]=font
    }

    fun include(item: JSONObject, run: JSONObject) {
        val mask = run.getJSONObject("raster")
        if (mask.getBoolean("matched")) return
        val fontIds = run.getJSONArray("instances")
        val indices = (0 until fontIds.length()).map {
            val face = fontIds.getJSONObject(it)
            val key = face.getString("decodedSHA256") to face.getInt("ttcIndex")
            faces.getOrPut(key) { faces.size }
        }.distinct()
        requests.put(record("ids" to JSONArray(indices),"text" to item.getString("text"),
            "language" to item.getString("language"),"kerning" to item.getString("kerning"),
            "size" to mask.getDouble("size"),"weight" to run.getInt("cssWeight"),
            "italic" to run.getBoolean("cssItalic"),"direction" to item.getString("direction"),
            "w" to mask.getInt("width"),"h" to mask.getInt("height"),"y" to mask.getInt("baseline")))
        masks.add(run)
    }

    private fun observe(rows: JSONArray): Boolean {
        if (rows.length()!=masks.size) return false
        var ok = true
        for ((index,run) in masks.withIndex()) {
            val sample = rows.optJSONObject(index)
            val mask = run.getJSONObject("raster")
            if (sample==null || sample.has("failure")) {
                mask.put("bindingFailure",sample?.optString("failure","sample") ?: "sample")
                ok=false
                continue
            }
            val proof = sample.getJSONArray("files")
            val ids = requests.getJSONObject(index).getJSONArray("ids")
            val valid = proof.length()==ids.length() && proof.length()>0 && (0 until ids.length()).all {
                val expected = faces.keys.elementAt(ids.getInt(it))
                val file = proof.getJSONObject(it)
                file.getString("decodedSHA256")==expected.first && file.getInt("ttcIndex")==expected.second &&
                    file.getString("resizedSHA256")!=sample.getString("pixelSHA256") &&
                    (!file.has("local") || (file.getJSONObject("local").getString("name")==names[expected] &&
                        file.getJSONObject("local").getBoolean("loaded") &&
                        file.getJSONObject("local").getBoolean("missingRejected")))
            }
            val matched = valid && mask.getBoolean("ink") && run.getBoolean("faceAvailable") &&
                sample.getString("language")==run.getString("canvasLanguage") &&
                sample.getString("direction")==run.getString("direction") &&
                sample.getString("kerning")==run.getString("kerning") &&
                sample.getString("textSHA256")==run.getString("textSHA256") &&
                sample.getString("pixelSHA256")==mask.getString("pixelSHA256") &&
                sample.getInt("weight")==run.getInt("weight") && sample.getBoolean("italic")==run.getBoolean("italic") &&
                kotlin.math.abs(sample.getDouble("size")-run.getDouble("fontSize")*mask.getDouble("scale"))<=0.0001 &&
                kotlin.math.abs(sample.getDouble("size")-mask.getDouble("size"))<=0.0001 &&
                kotlin.math.abs(sample.getDouble("advance")-mask.getDouble("advance"))<=1.0/64
            mask.put("binding",sample.put("matched",matched))
            if (!matched) ok=false
        }
        return ok
    }

    private fun serve(sha: String): WebResourceResponse {
        val bytes = runCatching {
            val font = files[sha] ?: return@runCatching null
            val file=font.file
            if(file!=null && file.isFile && file.canRead() && file.length() in 1L..(48L shl 20)) {
                file.readBytes().also { check(digest(it)==sha) }
            } else {
                val buffer = font.buffer.duplicate().apply { rewind() }
                check(buffer.remaining() in 1..(48 shl 20))
                ByteArray(buffer.remaining()).also { buffer.get(it);check(digest(it)==sha) }
            }
        }.getOrNull()
        return if(bytes!=null) WebResourceResponse("application/octet-stream",null,200,"OK",
            mapOf("Cache-Control" to "no-store"),ByteArrayInputStream(bytes))
        else WebResourceResponse("text/plain",null,403,"Forbidden",emptyMap(),ByteArrayInputStream(byteArrayOf()))
    }

    @SuppressLint("SetJavaScriptEnabled")
    fun run(activity: Activity, done: (Boolean) -> Unit) {
        if (masks.isEmpty()) { done(true);return }
        val handler = Handler(Looper.getMainLooper())
        val web = WebView(activity)
        val base = "https://"+UUID.randomUUID()+".invalid/"
        var ended = false
        var started = false
        fun finish(valid: Boolean, stage:String="receipt") {
            if (ended) return
            ended=true
            handler.removeCallbacksAndMessages(null)
            web.stopLoading()
            web.destroy()
            if(!valid) for(run in masks){
                val mask=run.getJSONObject("raster")
                if(!mask.has("binding")&&!mask.has("bindingFailure"))mask.put("bindingFailure",stage)
            }
            done(valid)
        }
        fun read() {
            if (ended) return
            web.evaluateJavascript("globalThis.proof || null") { raw ->
                if (!ended) {
                    if (raw=="null") handler.postDelayed(::read,25)
                    else finish(runCatching { observe(JSONArray(raw)) }.getOrDefault(false))
                }
            }
        }
        val inventory = SystemFaces()
        val inputs = JSONArray(faces.keys.map { id ->
            val data=record("sha" to id.first,"index" to id.second)
            val font=system[id]
            if (font!=null) {
                data.put("range",FontStack.range(font.style.weight,font.axes.orEmpty().any { it.tag=="wght" }))
            }
            val name=font?.let { runCatching { inventory.name(it) }.getOrNull() }
            if(name!=null){ names[id]=name;data.put("systemName",name) }
            data
        })
        for (run in masks) {
            val instances=run.getJSONArray("instances")
            for(i in 0 until instances.length()){
                val face=instances.getJSONObject(i)
                val key=face.getString("decodedSHA256") to face.getInt("ttcIndex")
                names[key]?.let { face.put("systemPostScript",it) }
            }
        }
        web.settings.apply {
            javaScriptEnabled=true
            allowFileAccess=false
            allowContentAccess=false
            domStorageEnabled=false
        }
        web.webViewClient = object: WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val url=request.url.toString()
                if(request.method=="GET" && request.isForMainFrame && url==base) {
                    val policy="default-src 'none';connect-src 'self';font-src 'self';base-uri 'none';frame-ancestors 'none'"
                    return WebResourceResponse("text/html","utf-8",200,"OK",mapOf("Cache-Control" to "no-store",
                        "Content-Security-Policy" to policy),ByteArrayInputStream("<!doctype html><title>Font measurement</title>".encodeToByteArray()))
                }
                return serve(if(request.method=="GET" && url.startsWith(base)) url.removePrefix(base) else "")
            }
            override fun onPageFinished(view: WebView, url: String?) {
                if (ended || started) return
                started=true
                val data=record("input" to inputs,"runs" to requests)
                val program="("+bindingScript+")("+data+").then(v=>globalThis.proof=v,"+
                    "()=>globalThis.proof=Array("+masks.size+").fill({failure:'render'}));void 0"
                web.evaluateJavascript(program,null)
                handler.postDelayed(::read,25)
            }
        }
        handler.postDelayed({finish(false,if(started)"timeout" else "navigation")},15000)
        web.loadUrl(base)
    }
}

private val bindingScript = """
async ({input,runs})=>{
  const hash=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    v=>v.toString(16).padStart(2,'0')).join('')
  // A browser FontFace consumes one SFNT. Preserve every SFNT table from
  // the selected TTC face and retain both the original and extracted hashes.
  function sfnt(buffer,index){
    const src=new DataView(buffer)
    if(src.getUint32(0)!==0x74746366){if(index!==0)throw Error();return buffer}
    if(index>=src.getUint32(8))throw Error()
    const start=src.getUint32(12+index*4),n=src.getUint16(start+4)
    if(!n||n>256)throw Error()
    let size=12+n*16
    const tables=[]
    for(let i=0;i<n;i++){
      const p=12+i*16,at=src.getUint32(start+p+8),len=src.getUint32(start+p+12)
      if(at+len>buffer.byteLength)throw Error()
      tables.push({p,at,len,offset:size})
      size+=Math.ceil(len/4)*4
    }
    if(size>48*1024*1024)throw Error()
    const out=new Uint8Array(size),view=new DataView(out.buffer)
    out.set(new Uint8Array(buffer,start,12+n*16))
    let head=0
    for(const {p,at,len,offset} of tables){
      out.set(new Uint8Array(buffer,at,len),offset);view.setUint32(p+8,offset)
      if(view.getUint32(p)===0x68656164)head=offset
    }
    if(!head)throw Error()
    view.setUint32(head+8,0)
    let sum=0
    for(let i=0;i<size;i+=4)sum=(sum+view.getUint32(i))>>>0
    view.setUint32(head+8,(0xb1b0afba-sum)>>>0)
    return out.buffer
  }
  const loaded=await Promise.all(input.map(async ({sha,index,systemName,range='1 1000'},i)=>{
    let failure='request'
    try {
      const response=await fetch('/'+sha,{credentials:'omit',cache:'no-store'})
      if(response.status!==200)return {failure:'bytes'}
      failure='buffer'
      const body=await response.arrayBuffer()
      failure='digest'
      const decodedSHA256=await hash(body)
      if(sha!==decodedSHA256)throw Error()
      failure='sfnt'
      const bytes=sfnt(body,index),sfntSHA256=await hash(bytes)
      const faceNames=[]
      for(const factor of ['100%','137%']){
        const name='dp'+i+'x'+faceNames.length
        failure='descriptors'
        const face=new FontFace(name,bytes.slice(0),{weight:range,sizeAdjust:factor})
        failure='font'
        await face.load();document.fonts.add(face);faceNames.push(name)
      }
      const value={decodedSHA256,sfntSHA256,ttcIndex:index,faceNames,range}
      // Android may hint OS-local and dynamically decoded faces differently.
      // A local name is permitted only for the uniquely indexed system face,
      // never for a web font with a similar name. Keep both measurements.
      if(systemName)try{
        const missing=new FontFace('dpMissing'+i,'local("DP-Missing-'+i+'")')
        const missingRejected=await missing.load().then(()=>false,()=>true)
        if(!missingRejected)throw Error()
        const names=[]
        for(const factor of ['100%','137%']){
          const name='dpLocal'+i+'x'+names.length
          const face=new FontFace(name,'local("'+systemName+'")',{weight:range,sizeAdjust:factor})
          await face.load()
          if(face.status!=='loaded')throw Error()
          document.fonts.add(face)
          names.push(name)
        }
        value.localNames=names
        value.local={name:systemName,loaded:true,missingRejected,uniqueFaces:1}
      }catch{value.denied=systemName}
      return value
    }catch{return {failure}}
  }))
  const results=[]
  for(const run of runs){
    const {ids,text,size,weight,italic,direction,language,kerning,w,h,y}=run
    const canvas=document.createElement('canvas')
    canvas.lang=language
    const ctx=canvas.getContext('2d',{willReadFrequently:true})
    const failed=ids.find(i=>loaded[i].failure)
    if(failed!==undefined){results.push({failure:loaded[failed].failure});continue}
    async function draw(changed,system){
      canvas.width=w;canvas.height=h
      if('lang' in ctx)ctx.lang=language
      if('fontKerning' in ctx)ctx.fontKerning=kerning
      const families=ids.map(i=>(system&&loaded[i].localNames||loaded[i].faceNames)[Number(i===changed)]).join(',')
      ctx.font=(italic?'italic ':'normal ')+weight+' '+size+'px '+families
      ctx.direction=direction;ctx.textAlign='left';ctx.fillText(text,2,y)
      const pixels=ctx.getImageData(0,0,w,h).data,alpha=new Uint8Array(w*h)
      for(let i=0;i<alpha.length;i++)alpha[i]=pixels[i*4+3]
      return {pixelSHA256:await hash(alpha),advance:ctx.measureText(text).width}
    }
    const bytes=await draw(-1,false),files=[]
    const system=ids.some(i=>loaded[i].localNames)
    const normal=system?await draw(-1,true):bytes
    for(const id of ids){
      const {decodedSHA256,sfntSHA256,ttcIndex,range}=loaded[id]
      files.push({decodedSHA256,sfntSHA256,ttcIndex,range,local:loaded[id].local,denied:loaded[id].denied,
        resizedSHA256:(await draw(id,system)).pixelSHA256})
    }
    results.push({...normal,files,byteReplay:system?bytes:undefined,
      language:'lang' in ctx?ctx.lang:canvas.lang,direction:ctx.direction,kerning:ctx.fontKerning||'auto',
      textSHA256:await hash(new TextEncoder().encode(text)),size,weight,italic})
  }
  return results
}
""".trimIndent()
