package dev.domport.performance

import android.annotation.SuppressLint
import android.app.Activity
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.view.MotionEvent
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import dev.domport.DomportView
import dev.domport.LocalDocument
import dev.domport.NativeRuntime
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HttpsURLConnection

internal class Trial(
    private val activity: Activity,
    private val root: FrameLayout,
    private val driver: Driver,
    private val trial: JSONObject,
    private val observed: JSONObject,
    private val prepared: JSONObject,
    private val finish: (JSONObject) -> Unit,
) {
    private val index = trial.getInt("index")
    private val host = trial.getString("host")
    private val view = prepared.getJSONObject("view")
    private val web = trial.getString("source") == "web"
    private val collectors = prepared.optJSONObject("calibration")
    private val calibration = collectors?.let { JSONObject() }
    private val scripts = collectors?.let { JSONObject() }
    private val emptyIcons = AtomicInteger()
    private val scrolling = trial.getString("scene") == "scroll-200ms"
    private val scale = root.resources.displayMetrics.density
    private val display = Display(activity,root,web)
    private val checkLabels = web && host != "webview"
    private val bodyLabels = if (checkLabels)
        SceneInventory(view.optJSONObject("first") ?: view.getJSONObject("before")) else null
    private val responseLabels = if (checkLabels) SceneInventory(view.getJSONObject("after")) else null
    private val revisions = JSONArray()
    private val typography = Typography(driver.path,scale)
    private val clock = record("apiWait" to "0")
    private val captures = record("quantized" to true, "method" to "PixelCopy.window")
    private val memory = record("metric" to "pss")
    private val environment = record("observed" to observed,
        "model" to Build.MODEL,"osBuild" to Build.FINGERPRINT,
        "viewport" to array(kotlin.math.round(root.width/scale).toInt(),kotlin.math.round(root.height/scale).toInt()),
        "scale" to scale,"textScale" to activity.resources.configuration.fontScale,
        "power" to if (activity.getSystemService(BatteryManager::class.java).isCharging) "charging" else "battery",
        "thermal" to activity.getSystemService(PowerManager::class.java).currentThermalStatus.toString())
    private val stages = JSONArray()
    private val unavailable = JSONArray()
    private val scroll = JSONObject()
    private val events = JSONArray()
    private val contacts = JSONArray()
    private val network = Executors.newSingleThreadExecutor()
    private val api = JSONObject()
    private var active: View? = null
    private var ready = false
    private var displayed = false
    private var interactive = false
    private var entered = 0L
    private var body = 0L
    private var priming = trial.getString("cache") == "warm-primed"
    private var primed: JSONObject? = null
    private var tap: JSONObject? = null
    private var taps = 0
    private var delivered = 0
    private var mounts = 0
    private var closed = false
    private var settling = false
    private var settled = false
    private var replied = false
    private var glyphsCaptured = false
    private var armed = false
    private var scrollDone = !scrolling
    private var scrollActive = false
    private var initialFrames = 0
    private var offset = 0f
    private val timeout = Runnable { fail("No completion within the retained trial deadline") }

    private fun stage(name: String, start: Long, end: Long) {
        stages.put(record("name" to name,"start" to start.toString(),"end" to end.toString()))
    }

    fun start() {
        display.start(trial.getInt("hz"))
        root.postDelayed(timeout,60000)
        driver.enqueue({
            typography.prepare(view)
            record()
        }) {
            if (priming) enter() else measure()
        }
    }

    private fun collect(key: String, next: () -> Unit) {
        driver.enqueue({
            driver.send("memory",record("index" to index,"key" to key))
        }) {
            if (closed) return@enqueue
            val result = it.getJSONObject("measurement")
            memory.put(key,result)
            if (!result.getBoolean("complete")) unavailable.put("Incomplete $key child PSS")
            next()
        }
    }

    private fun measure() = collect("idle") {
        display.begin()
        enter()
    }

    private fun post() {
        check(!api.has("start"))
        val endpoint = URI(prepared.getString("actionURL"))
        check(endpoint.scheme=="https" && endpoint.host=="127.0.0.1")
        api.put("start",now().toString())
        network.execute {
            val ok = runCatching {
                val connection = endpoint.toURL().openConnection() as HttpsURLConnection
                try {
                    connection.instanceFollowRedirects = false
                    connection.connectTimeout = 5000
                    connection.readTimeout = 5000
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.setFixedLengthStreamingMode(1)
                    connection.setRequestProperty("Content-Type","text/plain;charset=UTF-8")
                    connection.outputStream.use { it.write(49) }
                    check(connection.responseCode == 200)
                    connection.inputStream.use { check(it.read()==49 && it.read()==-1) }
                } finally { connection.disconnect() }
            }.isSuccess
            val end = now()
            root.post {
                if (!closed) {
                    api.put("end",end.toString())
                    if (!ok) fail("Native asynchronous action failed")
                    else done()
                }
            }
        }
    }

    private fun prepareNative(): NativeScene {
        val scene = NativeScene(activity,driver.path,view,typography,trial.getString("scene")=="geometry-read-loop") {
            delivered++
            if (!prepared.isNull("actionURL")) post()
        }
        active = scene
        root.addView(scene,FrameLayout.LayoutParams(-1,-1))
        scene.showFrame(if (view.has("first")) "first" else "before")
        ready = !view.has("first")
        return scene
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun prepareBrowser(): WebView {
        val browser = WebView(activity)
        active = browser
        root.addView(browser,FrameLayout.LayoutParams(-1,-1))
        browser.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            useWideViewPort = false
            loadWithOverviewMode = false
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = !web
            setSupportZoom(false)
        }
        val primary = if (web) URI(prepared.getString("origin")) else null
        val authoredIcon = prepared.optBoolean("authoredIcon")
        browser.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest): WebResourceResponse? {
                when (WebAccess.decide(primary,authoredIcon,request.url.toString(),request.method,request.isForMainFrame)) {
                    WebAccess.Decision.LOAD -> return null
                    WebAccess.Decision.EMPTY_ICON -> {
                        emptyIcons.incrementAndGet()
                        return WebResourceResponse("image/x-icon",null,204,"No Content",emptyMap(),byteArrayOf().inputStream())
                    }
                    else -> Unit
                }
                root.post { fail("Unexpected network destination") }
                return WebResourceResponse("text/plain","UTF-8",403,"Forbidden",emptyMap(),byteArrayOf().inputStream())
            }
            override fun onPageStarted(v: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                if (active!==v) return
                display.navigation()
                if (!priming && !ready) stage("loader",entered,now())
            }
            override fun onPageCommitVisible(v: WebView, url: String?) {
                if (active===v) display.navigation()
            }
            override fun onPageFinished(v: WebView,url: String?) {
                if (active!==v) return
                display.navigation()
                if (ready) return
                if (!priming) stage("load",entered,now())
                ready = true
                gate()
            }
        }
        if (web) browser.loadUrl(prepared.getString("url"))
        else browser.loadDataWithBaseURL("https://sample.test/",source().decodeToString(),"text/html","UTF-8",null)
        return browser
    }

    private fun source(): ByteArray {
        val start = now()
        val data = File(driver.path,"local/"+prepared.getString("file")+".html").readBytes()
        if (!priming) stage("read",start,now())
        return data
    }

    private fun prepareDocument(): DomportView {
        val host = DomportView(activity)
        active = host
        root.addView(host,FrameLayout.LayoutParams(-1,-1))
        val runtime = NativeRuntime(observe={ item ->
            if (active===host && !priming && item.type=="loaded") stage("load",entered,item.monotonicNs)
            if (active===host && !priming && item.type=="pointer-down" && scrolling && replied) {
                val start = item.values.getValue("startNs") as Long
                val duration = item.values.getValue("durationNs") as Long
                if (start>=scroll.optLong("touchNs",Long.MAX_VALUE) && duration>=200_000_000L) {
                    scroll.put("start",start.toString()).put("end",(start+duration).toString())
                        .put("receipt",record("source" to "dp_pointer","durationNs" to duration.toString()))
                    if (scroll.has("releaseNs")) recordMotion(offset.toDouble())
                }
            }
        })
        host.onApplied = { event ->
            if (active===host) {
                if (!priming) {
                    mounts++
                    revisions.put(record("kind" to "mount","generation" to event.generation.toString(),
                        "revision" to event.revision.toString(),"time" to event.monotonicNs.toString()))
                    if (!clock.has("mount")) clock.put("mount",event.monotonicNs.toString())
                    stage("mount",event.monotonicNs,now())
                }
                if (!web) { ready = true; gate() }
            }
        }
        host.onTap = { if (active===host) delivered++ }
        host.onFirstContentPresented = { event ->
            if (active===host && !priming && !clock.has("hostPresentation"))
                clock.put("hostPresentation",event.monotonicNs.toString())
        }
        host.onScrollObservation = { e ->
            if (active===host && !priming && scrolling) {
                events.put(record("phase" to e.phase, "at" to e.monotonicNs.toString(),
                    "duration" to e.durationNs.toString(),"offset" to e.y,"view" to e.viewId))
                if (e.phase=="drag" || e.phase=="momentum") offset = e.y
            }
        }
        runtime.onNavigation = { navigation ->
            if (active===host) {
                when (navigation.kind.name) {
                    "COMPLETE" -> if (!ready) {
                        if (!priming) stage("load",entered,now())
                        ready = true
                        gate()
                    }
                    "FAILED","CANCELLED" -> fail("Document navigation failed")
                }
            }
        }
        host.onError = { if (active===host) fail("Domport failure "+it.code) }
        display.runtime = runtime
        host.attach(runtime)
        if (web) {
            runtime.configureRemote(File(driver.path,"profile").absolutePath,"performance",
                prepared.getString("ca").toByteArray())
            host.loadURL(URI(prepared.getString("url")))
        } else host.load(LocalDocument(URI("https://sample.test/"),source()))
        return host
    }

    private fun enter() {
        if (closed) return
        ready = false
        displayed = false
        interactive = false
        entered = now()
        if (!priming) clock.put("entry",entered.toString())
        val document = when (host) {
            "native" -> prepareNative()
            "webview" -> prepareBrowser()
            "domport" -> prepareDocument()
            else -> error("Unexpected host")
        }
        if (closed) return
        display.waitFor(document,view.getJSONObject("body"),entered,"body",bodyLabels) { marker ->
            body = marker.getLong("latestNs")
            if (!priming) {
                captures.put("before",marker)
                clock.put("body",body.toString())
                stage("entry",entered,body)
                root.postDelayed(::settle,((body+5_000_000_000L-now()+999_999L)/1_000_000L).coerceAtLeast(0))
            }
            capture(document,"first") {
                driver.enqueue({
                    if (web) Bench.invoke("bodyVisible","index" to index) else record()
                }) {
                    if (active===document) {
                        if (document is NativeScene && !ready) {
                            document.showFrame("before")
                            ready = true
                        }
                        displayed = true
                        gate()
                    }
                }
            }
        }
    }

    // The collector only exists in a separate cold WebView calibration APK.
    // A null response means the required visual state has not arrived yet.
    // The normal trial deadline remains in force during these observations.
    private fun capture(document: View, phase: String, next: () -> Unit) {
        val collectors = this.collectors
        if (collectors == null || (phase == "first" && !view.has("first"))) return next()
        if (document !is WebView || priming || !collectors.has(phase) || calibration!!.has(phase))
            return fail("Unexpected calibration phase")
        val expression = collectors.getString(phase)
        scripts!!.put(phase, digest(expression.toByteArray(Charsets.UTF_8)))
        fun inspect() {
            if (closed || active !== document) return
            document.evaluateJavascript(expression) { raw ->
                if (closed || active !== document) return@evaluateJavascript
                if (raw == null || raw == "null") {
                    root.postOnAnimation { inspect() }
                    return@evaluateJavascript
                }
                val observed = runCatching {
                    require(raw.length <= 4 * 1024 * 1024)
                    JSONObject(raw).apply {
                        getJSONObject("marker")
                        getJSONArray("items")
                        if (phase == "before") getJSONObject("tap").getJSONArray("rect")
                    }
                }.getOrNull() ?: return@evaluateJavascript fail("Invalid calibration observation")
                calibration.put(phase,observed)
                next()
            }
        }
        inspect()
    }

    private fun gate() {
        val document = active ?: return
        if (closed || !ready || !displayed || interactive) return
        interactive = true
        capture(document,"before") { waitForControl(document) }
    }

    private fun waitForControl(document: View) {
        display.waitFor(document,view.getJSONObject("tap"),body,if (priming) "primer" else "control") { control ->
            if (priming) {
                driver.enqueue({
                    if (web) Bench.invoke("primeComplete","index" to index) else record()
                }) {
                    primed = record("complete" to true,"body" to body.toString(),"end" to now().toString())
                    detach()
                    priming = false
                    root.postOnAnimation { measure() }
                }
            } else {
                captures.put("control",control)
                if (web) {
                    val expected=calibration?.getJSONObject("before")?.getJSONObject("tap")
                        ?.getJSONArray("rect") ?: view.getJSONObject("tap").getJSONArray("rect")
                    val liveBounds=control.getJSONArray("rect")
                    if ((0..3).any { kotlin.math.abs(liveBounds.getDouble(it)-expected.getDouble(it))*scale > 1.5 }) {
                        fail("Measured control differs from the calibrated input area")
                        return@waitFor
                    }
                }
                inspectFonts(document,typography) {
                    armed = true
                    val request = record("index" to index)
                    calibration?.let {
                        request.put("rect",it.getJSONObject("before").getJSONObject("tap").getJSONArray("rect"))
                    }
                    driver.enqueue({ driver.send("tap",request) }) {}
                }
            }
        }
    }

    fun touch(event: MotionEvent, dispatch: Long) {
        if (closed) return
        if (!armed || !activity.hasWindowFocus() || activity.display?.displayId!=0 || root.display?.displayId!=0) {
            fail("Unscheduled input")
            return
        }
        if (scrolling && replied) { scrollTouch(event); return }
        if (event.actionMasked!=MotionEvent.ACTION_DOWN && event.actionMasked!=MotionEvent.ACTION_UP) return
        val document = active ?: return
        val location = IntArray(2)
        root.getLocationOnScreen(location)
        val x = (event.rawX-location[0])/scale
        val y = (event.rawY-location[1])/scale
        val time = event.eventTimeNanos
        val down = event.actionMasked==MotionEvent.ACTION_DOWN
        contacts.put(record("phase" to if (down) "down" else "up","hardwareNs" to time.toString(),
            "dispatchNs" to dispatch.toString(),"x" to x,"y" to y))
        if (down) return
        taps++
        if (taps!=1) { fail("Duplicate tap"); return }
        tap = record("x" to x,"y" to y)
        clock.put("input",time.toString()).put("inputDispatch",dispatch.toString())
        stage("input",time,dispatch)
        display.waitFor(document,view.getJSONObject("after").getJSONObject("marker"),time,"response",responseLabels) { marker ->
            val end = marker.getLong("latestNs")
            captures.put("after",marker).put("change",record("before" to marker.getString("baselineSHA256"),
                "after" to marker.getString("pixelSHA256")))
            clock.put("response",end.toString())
            stage("response-visible",time,end)
            replied = true
            if (scrolling) {
                fun gesture() { driver.enqueue({ driver.send("scroll",record("index" to index)) }) {} }
                if (document is WebView) {
                    document.evaluateJavascript("document.querySelector('#scroll').scrollTop") { raw ->
                        offset = raw?.toFloatOrNull() ?: return@evaluateJavascript fail("Missing scroll origin")
                        gesture()
                    }
                } else {
                    offset = document.views().maxOfOrNull { it.scrollY/scale } ?: 0f
                    gesture()
                }
            }
            capture(document,"after") {
                inspectFonts(document,typography) { glyphsCaptured=true; done() }
            }
        }
    }

    private fun scrollTouch(event: MotionEvent) {
        val doc = active ?: return
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (scrollActive || scrollDone) { fail("Extra scroll gesture"); return }
                scrollActive = true
                initialFrames = display.frames
                display.beginScroll(view.getJSONObject("scroll").getJSONArray("rect").rect())
                scroll.put("touchNs",event.eventTimeNanos.toString()).put("offsetBefore",offset)
            }
            MotionEvent.ACTION_CANCEL -> fail("Scroll gesture cancelled")
            MotionEvent.ACTION_UP -> if (scrollActive) {
                scrollActive = false
                scroll.put("releaseNs",event.eventTimeNanos.toString())
                when (doc) {
                    is WebView -> root.post { browserScroll(doc) }
                    is NativeScene -> {
                        val start = scroll.getLong("touchNs")
                        scroll.put("start",start.toString()).put("end",(start+200_000_000L).toString())
                            .put("receipt",record("source" to "native-contact","blocked" to false))
                        recordMotion(((doc.scroll?.scrollY ?: 0)/scale).toDouble())
                    }
                    else -> if (scroll.has("receipt")) recordMotion(offset.toDouble())
                }
            }
        }
    }

    private fun browserScroll(browser: WebView) {
        if (closed) return
        val lower = now()
        browser.evaluateJavascript("""(()=>{
            const e=document.querySelector('#scroll'),turn=window.domportBenchScroll;
            return e&&turn?{offset:e.scrollTop,turn,sample:performance.now()}:null;
        })()""") { raw ->
            val upper = now()
            val response = runCatching { JSONObject(raw) }.getOrNull()
            if (response==null) { fail("Missing WebView blocked-script receipt"); return@evaluateJavascript }
            val turn = response.getJSONObject("turn")
            val sample = response.getDouble("sample")
            val start = turn.getDouble("start")
            val end = turn.getDouble("end")
            if (sample<end || end<=start || sample-start>5000 || turn.getDouble("blockedMs")<200) {
                fail("Invalid WebView interval")
                return@evaluateJavascript
            }
            fun at(ms: Double) = (lower+(upper-lower)/2-((sample-ms)*1_000_000).toLong()).toString()
            scroll.put("start",at(start)).put("end",at(end)).put("receipt",record(
                "source" to "performance.now","mappingStart" to lower.toString(),"mappingEnd" to upper.toString(),
                "sampleMs" to sample,"turn" to turn))
            recordMotion(response.getDouble("offset"))
        }
    }

    private fun recordMotion(after: Double) {
        if (closed || scrollDone) return
        display.endScroll()
        val start = scroll.getLong("start")
        val end = scroll.getLong("end")
        val points = JSONArray()
        val hashes = mutableSetOf<String>()
        for (i in 0 until display.motion.length()) {
            val sample = display.motion.getJSONObject(i)
            if (sample.getLong("sampleStartNs")>=start && sample.getLong("time")<=end) {
                points.put(sample)
                hashes.add(sample.getString("pixelSHA256"))
            }
        }
        scroll.put("offsetAfter",after).put("vsyncs",display.frames-initialFrames)
            .put("frames",points.length()).put("samples",points)
        scrollDone = true
        if (after<=scroll.getDouble("offsetBefore") || hashes.size<2)
            fail("No displayed movement during scrolling")
        else done()
    }

    private fun settle() {
        if (closed || settling) return
        val left = body+5_000_000_000L-now()
        if (left>0) {
            root.postDelayed(::settle,(left+999_999)/1_000_000)
            return
        }
        settling = true
        clock.put("settled",now().toString())
        collect("settled") {
            clock.put("settledEnd",now().toString())
            display.stop()
            settled = true
            done()
        }
    }

    private fun detach() {
        val doc = active ?: return
        active = null
        root.removeView(doc)
        when (doc) {
            is DomportView -> doc.dispose()
            is WebView -> { doc.stopLoading(); doc.destroy() }
        }
    }

    fun close() {
        if (closed) return
        closed = true
        root.removeCallbacks(timeout)
        display.close()
        detach()
        network.shutdownNow()
    }

    private fun done() {
        if (!closed && settled && replied && glyphsCaptured && scrollDone && (!api.has("start") || api.has("end"))) {
            if (host=="native" && delivered!=1) fail("Native press count differs")
            else complete(null)
        }
    }
    fun fail(reason: String) = complete(reason)

    private fun complete(reason: String?) {
        if (closed) return
        clock.put("periods",display.periods).put("expectedPeriods",display.expectedPeriods)
            .put("cadence",display.cadence())
        environment.put("webview",WebView.getCurrentWebViewPackage()?.versionName ?: JSONObject.NULL)
        active?.let { environment.put("content",array(it.width,it.height)) }
        typography.report(environment,unavailable)
        val counters = record("presentedFrames" to display.windowFrames.length(),"vsyncs" to display.frames)
        if (host=="webview") counters.put("unrequestedIcons",emptyIcons.get())
            .put("retiredPageReads",display.retiredReads)
        if (display.windowFrames.length()==0 || (0 until display.windowFrames.length()).any {
                display.windowFrames.getJSONObject(it).getInt("dropped")>0
            }) unavailable.put("Missing completed window frames")
        if (host=="domport") counters.put("mounts",mounts)
        if (active is NativeScene && trial.getString("scene")=="geometry-read-loop")
            counters.put("geometryReads",(active as NativeScene).reads)
        val row = record("trial" to trial,"sha" to driver.sha,"status" to if (reason==null) "PASS" else "FAIL",
            "payloadSHA256" to prepared.getString("payloadSHA256"),
            "cleanProfile" to true,"primed" to primed,"environment" to environment,"clock" to clock,
            "observed" to observed,"display" to captures,"memory" to memory,"tap" to tap,
            "contacts" to contacts,"windowFrames" to display.windowFrames,"server" to null,
            "stages" to stages,"counters" to counters,"unavailable" to unavailable,
            "jank" to display.jank,"lostInput" to if (taps==1 && replied) 0 else 1)
        if (host=="domport" && web) row.put("events",revisions)
        if (reason!=null) row.put("reason",reason).put("lastReading",display.lastReading)
        if (calibration != null) row.put("calibration",calibration).put("calibrationScripts",scripts)
        if (api.length()>0) row.put("api",api)
        if (scrolling) row.put("scroll",scroll.put("observations",events))
        close()
        if (reason==null && host=="webview") typography.confirm(activity,unavailable) { finish(row) }
        else finish(row)
    }
}
