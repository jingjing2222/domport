package dev.domport.performance

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Debug
import android.view.MotionEvent
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.math.floor

class MainActivity : Activity() {
    private lateinit var root: FrameLayout
    private lateinit var driver: Driver
    private var current: Trial? = null
    private var started = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        check(savedInstanceState == null && !Debug.isDebuggerConnected())
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT<35) {
            @Suppress("DEPRECATION")
            window.setDecorFitsSystemWindows(false)
        }
        val safe = FrameLayout(this)
        root = FrameLayout(this).also { it.setBackgroundColor(Color.WHITE) }
        safe.addView(root, FrameLayout.LayoutParams(-1, -1))
        setContentView(safe)
        driver = Driver(this)
        safe.setOnApplyWindowInsetsListener { view, w ->
            val margins = w.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            view.setPadding(margins.left, margins.top, margins.right, margins.bottom)
            if (!started) {
                started = true
                safe.post {
                    val scale = resources.displayMetrics.density.toDouble()
                    val width = safe.width - margins.left - margins.right
                    val height = safe.height - margins.top - margins.bottom
                    // Keep the same inner physical rectangle for all actors.
                    // A rounded-up pixel can make WebView add a full CSS pixel.
                    val x = floor(floor(width / scale) * scale).toInt()
                    val y = floor(floor(height / scale) * scale).toInt()
                    root.layoutParams = FrameLayout.LayoutParams(x, y)
                    val deadline = now()+5_000_000_000L
                    fun measured(position: Int) {
                        if (root.isLayoutRequested && now()<deadline) {
                            root.postOnAnimation { measured(position) }
                            return
                        }
                        val loc = IntArray(2)
                        root.getLocationOnScreen(loc)
                        check(root.width == x && root.height == y)
                        check(loc[0] == margins.left && loc[1] == margins.top)
                        val observed = record("bounds" to JSONArray(listOf(safe.width, safe.height)),
                            "insets" to JSONArray(listOf(margins.left, margins.top, margins.right, margins.bottom)),
                            "content" to JSONArray(listOf(root.width, root.height)),
                            "remainder" to JSONArray(listOf(width - root.width, height - root.height)), "scale" to scale)
                        start(position, observed)
                    }
                    driver.setup(::measured)
                }
            }
            w
        }
        safe.requestApplyInsets()
    }

    private fun start(position: Int, observed: JSONObject) {
        val trials = driver.plan.getJSONArray("trials")
        if (trials.length() == 0) {
            driver.enqueue({ driver.send("viewport", observed) }) { finishAndRemoveTask() }
            return
        }
        val trial = trials.getJSONObject(position)
        val index = trial.getInt("index")
        var activeServer = false
        fun finish(row: JSONObject) {
            current = null
            driver.failure = null
            driver.enqueue({
                if (activeServer) {
                    val result = runCatching { Bench.invoke("finish", "index" to index) }.getOrNull()
                    row.put("server", result ?: JSONObject.NULL)
                    if (result?.optBoolean("complete") != true) {
                        if (!row.has("reason")) row.put("reason", "Incomplete TLS replay")
                        row.put("status", "FAIL")
                    }
                    activeServer = false
                }
                driver.send("row", row)
            }) { finishAndRemoveTask() }
        }
        driver.failure = { reason -> current?.fail(reason) ?: finish(record(
            "trial" to trial, "sha" to driver.sha, "status" to "FAIL", "reason" to reason)) }
        driver.enqueue({
            driver.send("bounds", record("observed" to observed, "index" to index))
            val descriptor = JSONObject(File(driver.path, "views.json").readText()).getJSONObject(trial.getString("key"))
            val hash = trial.getString("payloadSHA256")
            check(hash == descriptor.getString("payloadSHA256"))
            val prepared = if (trial.getString("source") == "web") {
                val init = Bench.invoke("init", "index" to index, "assets" to driver.path.absolutePath,
                    "sha" to driver.sha, "platform" to "android", "stage" to driver.plan.getString("stage"), "trial" to trial)
                activeServer = true
                check(init.getString("origin").startsWith("https://127.0.0.1:"))
                check(init.getString("payloadSHA256") == hash && init.getString("key") == trial.getString("key"))
                check(!init.getBoolean("waitsForAPI") && init.getInt("apiDelayMs") == 0)
                val icon = digest("GET /favicon.ico".toByteArray())
                val captured = descriptor.getJSONArray("resources")
                init.put("authoredIcon",(0 until captured.length()).any {
                    captured.getJSONObject(it).getString("routeSHA256") == icon
                })
                init
            } else {
                val name = trial.getString("scene")
                check(name.matches(Regex("[a-z0-9-]+")))
                val source = File(driver.path, "local/$name.html")
                check(digest(source.readBytes()) == hash)
                record("file" to name, "payloadSHA256" to hash)
            }
            if (driver.plan.optBoolean("calibration")) {
                check(trial.getString("host") == "webview" && trial.getString("source") == "web")
                check(trial.getString("cache") == "cold-reset" && !trial.getBoolean("warmup"))
                check(trial.getInt("cell") == 0 && position == index)
                val collectors = JSONObject(File(driver.path, "calibration.json").readText())
                prepared.put("calibration", collectors.getJSONObject(trial.getString("key")))
            }
            prepared.put("view", descriptor.getJSONObject("view"))
        }) { prepared ->
            val run = Trial(this, root, driver, trial, observed, prepared, ::finish)
            current = run
            run.start()
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        current?.touch(event, now())
        return super.dispatchTouchEvent(event)
    }

    override fun onDestroy() {
        current?.close()
        driver.close()
        super.onDestroy()
    }
}
