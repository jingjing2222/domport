package dev.domport.bench

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.os.BatteryManager
import android.os.Bundle
import android.os.PowerManager
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import dev.domport.DomportView
import dev.domport.NativeRuntime
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import kotlin.math.roundToInt

class MainActivity : Activity() {
    private lateinit var root: FrameLayout
    private lateinit var driver: Driver
    private var current: Trial? = null
    private var index = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        check(savedInstanceState == null)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val safe = FrameLayout(this)
        root = FrameLayout(this).also { it.setBackgroundColor(Color.WHITE) }
        safe.setOnApplyWindowInsetsListener { view, w ->
            val insets = w.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            w
        }
        safe.addView(root, FrameLayout.LayoutParams(-1,-1))
        setContentView(safe)
        driver = Driver(this)
        root.post { driver.setup { index = it; advance() } }
    }

    private fun advance() {
        val plan = driver.trials.getJSONObject(index)
        val dir = File(noBackupFilesDir,"trial$index")
        check(plan.getInt("index") == index && dir.mkdir())
        driver.enqueue({ Bench.invoke("prepare","index" to index,"directory" to dir.absolutePath) }) {
            val trial = Trial(this, root, driver, dir, plan, it) { row ->
                current = null
                driver.enqueue({
                    row.put("server", Bench.invoke("trace", "index" to index))
                    val response = driver.submit(row)
                    check(dir.deleteRecursively())
                    response
                }) { ack ->
                    check(ack.getInt("index") == index)
                    driver.enqueue({ driver.send("retired", record("count" to index+1)) }) {
                        finishAndRemoveTask()
                    }
                }
            }
            current = trial
            trial.run()
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        current?.observeTouch(event)
        return super.dispatchTouchEvent(event)
    }

    override fun onDestroy() {
        current?.close()
        driver.close()
        super.onDestroy()
    }
}

private class Trial(
    val activity: Activity,
    val root: FrameLayout,
    val driver: Driver,
    val directory: File,
    val trial: JSONObject,
    val prepared: JSONObject,
    val finish: (JSONObject) -> Unit
) {
    private val index = trial.getInt("index")
    private val host = trial.getString("host")
    private val scenario = trial.getString("scenario")
    private val version = prepared.getInt("version")
    private val width = 260 - 20 * version
    private val density = root.resources.displayMetrics.density
    private val display = Display(activity,root)
    private val clocks = record("apiWait" to "0")
    private val captures = record("quantized" to true, "method" to "PixelCopy.window")
    private val memory = record("metric" to "pss")
    private val events = JSONArray()
    private val widths = JSONArray()
    private val presentation = JSONArray()
    private val unavailable = JSONArray()
    private val tap = TapSequence()
    private var document: View? = null
    private var live = true
    private var priming = false
    private var completed = false
    private var timersDone = false
    private var displayed = false
    private var changed = false
    private var nativeResponse = false
    private var primed: JSONObject? = null
    private val timeout = Runnable { if (live) fail("No completion within 45 seconds") }
    private fun pixels(css: Int) = (css*density).roundToInt()

    private fun observeMemory(key: String, then: () -> Unit) {
        driver.enqueue({ driver.send("memory", record("index" to index,"key" to key,"host" to host)) }) {
            if (!live) return@enqueue
            val measurement = it.getJSONObject("measurement")
            memory.put(key,measurement)
            if (!measurement.getBoolean("complete")) unavailable.put("Incomplete $key child PSS")
            then()
        }
    }

    fun run() {
        root.postDelayed(timeout,45000)
        check(version == trial.getInt("version"))
        display.start(trial.getInt("hz"))
        // The launcher resets only this temporary test package and starts a
        // fresh process for each trial. Never create a WebView to clear it.
        check(!File(activity.dataDir,"app_webview").exists())
        root.postDelayed({
            if (scenario=="url-warm" && host!="native") {
                priming=true
                enter()
            } else begin()
        },350)
    }

    private fun begin() = observeMemory("idle") {
        root.postOnAnimation {
            if (live) enter()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun enter() {
        if (!priming) display.beginMeasurement()
        val started=now()
        if (!priming) clocks.put("entry",started.toString())
        completed=host != "domport"
        val attached=when (host) {
            "native" -> View(activity).also { v ->
                v.setBackgroundColor(Color.rgb(0,102,255))
                v.setOnClickListener {
                    v.setBackgroundColor(Color.rgb(255,170,0))
                    v.layoutParams=v.layoutParams.apply { width=pixels(this@Trial.width-50) }
                    nativeResponse=true
                }
                root.addView(v,FrameLayout.LayoutParams(pixels(width),pixels(48),Gravity.TOP or Gravity.START))
            }
            "webview" -> WebView(activity).also { web ->
                root.addView(web,FrameLayout.LayoutParams(-1,-1))
                web.settings.javaScriptEnabled=true
                web.settings.useWideViewPort=true
                web.settings.textZoom=100
                web.settings.allowContentAccess=false
                web.settings.allowFileAccess=false
                web.webViewClient=WebViewClient()
                if (scenario.startsWith("url-") || scenario=="first-acquisition") {
                    web.loadUrl(prepared.getString("url"))
                } else {
                    val bytes=File(prepared.getString("html")).readText()
                    web.loadDataWithBaseURL("https://catalog.test/app/index.html",bytes,"text/html","UTF-8",null)
                }
            }
            "domport" -> DomportView(activity).also { v ->
                root.addView(v,FrameLayout.LayoutParams(-1,-1))
                val runtime=NativeRuntime(observe={ value ->
                    if (live && v===document && !priming && value.type=="width-read")
                        widths.put((value.values.getValue("width") as Number).toInt())
                })
                runtime.onNavigation={ item ->
                    if (live && v===document) {
                        val kind=item.kind.name.lowercase()
                        if (!priming) events.put(record("kind" to kind,"generation" to item.generation,
                            "request" to item.request,"time" to now().toString()))
                        if (kind=="complete") { completed=true; gate() }
                        else if (kind=="failed" && scenario!="recovery") fail("Unexpected navigation failure")
                    }
                }
                v.onFirstMount={ if (!priming) clocks.put("mount",it.monotonicNs.toString()) }
                v.onFirstContentPresented={
                    if (!priming) {
                        presentation.put(it.generation)
                        clocks.put("hostPresentation",it.monotonicNs.toString())
                    }
                }
                v.onError={ fail("Domport failure "+it.code) }
                v.attach(runtime)
                if (scenario.startsWith("url-")) {
                    runtime.configureRemote(File(directory,"profile").absolutePath, "bench",
                        prepared.getString("ca").toByteArray())
                    v.loadURL(URI(prepared.getString("url")))
                } else {
                    val data=prepared.getJSONObject("registration").toString().toByteArray()
                    runtime.registerApp(data)
                    data.fill(0)
                    v.open("catalog")
                }
            }
            else -> error("Unrecognized trial")
        }
        document=attached
        display.observe(started,width,false) { time, body ->
            if (!live) return@observe
            displayed=true
            if (priming) {
                primed=body
            } else {
                clocks.put("body",time.toString())
                captures.put("before",body)
                settle(time)
            }
            gate()
        }
    }

    private fun settle(body: Long) {
        if (!live) return
        // Handler deadlines are in whole milliseconds. The callback can
        // arrive a fraction of a millisecond before the measured interval.
        val remaining = 5_000_000_000L - (now() - body)
        if (remaining > 0) {
            root.postDelayed({ settle(body) }, (remaining + 999_999L) / 1_000_000L)
            return
        }
        display.endMeasurement()
        clocks.put("settled",now().toString())
        observeMemory("settled") {
            clocks.put("settledEnd",now().toString())
            timersDone=true
            gate()
        }
    }

    private fun detach() {
        val view=document ?: return
        document=null
        root.removeView(view)
        when (view) {
            is DomportView -> view.dispose()
            is WebView -> { view.stopLoading(); view.destroy() }
        }
    }

    private fun gate() {
        if (!live || !completed || !displayed) return
        if (priming) {
            priming=false
            displayed=false
            detach()
            root.postDelayed({ if (live) begin() },300)
            return
        }
        if (!tap.requested) {
            if (!activity.hasWindowFocus() || root.display?.displayId != 0) {
                fail("Benchmark lost default display focus")
                return
            }
            val xy=IntArray(2)
            root.getLocationOnScreen(xy)
            val action=record("index" to index, "x" to xy[0]+pixels(32),"y" to xy[1]+pixels(24))
            tap.arm(now())
            driver.enqueue({ driver.tap(action) }) {}
        }
        if (!timersDone || !changed) return
        if (!tap.complete) { fail("Incomplete touch sequence"); return }
        if (host=="native" && !nativeResponse) { fail("Unexpected native dispatch"); return }
        with(display.timeline) {
            clocks.put("firstFrameNs",firstFrameNs.toString())
            clocks.put("lastFrameNs",lastFrameNs.toString())
            clocks.put("firstCallbackNs",firstCallbackNs.toString())
            clocks.put("callbackCount",callbackCount)
        }
        clocks.put("periods",display.intervals).put("expectedPeriods",display.expectedPeriods)
        val env=record("viewport" to JSONArray(listOf(root.width/density,root.height/density)),
            "scale" to density,"textScale" to activity.resources.configuration.fontScale,
            "webview" to WebView.getCurrentWebViewPackage()?.versionName,
            "fonts" to JSONArray(),
            "power" to if(activity.getSystemService(BatteryManager::class.java).isCharging) "charging" else "battery",
            "thermal" to activity.getSystemService(PowerManager::class.java).currentThermalStatus.toString())
        val row=record("trial" to trial,"status" to "PASS","sha" to driver.sha,
            "clock" to clocks,"display" to captures,"memory" to memory,"environment" to env,
            "cleanProfile" to true,
            "lifecycle" to events, "widths" to widths, "presentedGenerations" to presentation,
            "jank" to display.jank,"lostInput" to 0,"unavailable" to unavailable,"primed" to primed)
        close()
        finishWithInput(row)
    }

    // Only the temporary trial counts its own armed input. Never store
    // coordinates, device IDs, MotionEvents or the contents of other views.
    fun observeTouch(event: MotionEvent) {
        if (!live) return
        val count = event.pointerCount
        val id = if (count == 1) event.getPointerId(0) else -1
        val time = event.eventTimeNanos
        if (!tap.observe(event.actionMasked,event.downTime,time,count,id)) {
            fail("Invalid touch sequence")
            return
        }
        if (tap.complete) touch(time,now(),activity.window.decorView.display?.displayId ?: -1)
    }

    private fun finishWithInput(row: JSONObject) {
        row.put("tap",record("requested" to tap.requested,"down" to tap.down,"up" to tap.up,"cancel" to tap.cancel))
        finish(row)
    }

    private fun touch(time: Long, dispatch: Long, displayId: Int) {
        if (!activity.hasWindowFocus() || displayId != 0 || root.display?.displayId != 0) {
            fail("Input outside the focused benchmark")
            return
        }
        if (time > dispatch || time < clocks.getString("body").toLong()) {
            fail("Input outside presentation window")
            return
        }
        clocks.put("input",time.toString()).put("inputDispatch",dispatch.toString())
        display.observe(time,width-50,true) { end, after ->
            clocks.put("response",end.toString())
            captures.put("after",after)
            changed=true
            gate()
        }
    }

    private fun fail(reason: String) {
        if (!live) return
        close()
        finishWithInput(record("trial" to trial,"status" to "FAIL","sha" to driver.sha,"reason" to reason,
            "lifecycle" to events,"widths" to widths,"clock" to clocks,"display" to captures,
            "lostInput" to if (tap.requested && !changed) 1 else 0))
    }
    fun close() {
        live=false
        root.removeCallbacks(timeout)
        display.stop()
        detach()
    }
}
