package dev.domport.extensiontests

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import dev.domport.*
import dev.domport.extensions.*
import dev.domport.generated.*
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

private fun sha256(bytes: ByteArray) =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

private enum class Scenario {
    installed, production, missing, older, requiredMissing, requiredOlder,
    permission, policy, revoke, replacement;
    val required get() = this == requiredMissing || this == requiredOlder
    val delayed get() = this == revoke || this == replacement
    val haptics get() = this != missing && this != requiredMissing
    val probes get() = haptics && this != production
    fun requirements(source: ByteArray): ByteArray {
        if (!required && this != older) return source
        val manifest = JSONObject(source.decodeToString())
        val features = manifest.getJSONArray("features")
        val method = (0 until features.length()).map { features.getJSONObject(it) }
            .single { it.getString("id") == "domport.haptics" }
        method.put("required", required).put("minMinor", if (this == requiredMissing) 0 else 1)
        return manifest.toString().toByteArray()
    }
}

/** Real P10 JNI, a fresh host per case, and the generated Kotlin provider.
 * Hold replies only after the real provider has returned, to exercise late delivery.
 */
class IntegratedTest : Activity() {
    private val ui = Handler(Looper.getMainLooper())
    private val events = JSONArray()
    private val pending = Scenario.entries.iterator()
    private val app by lazy { assets.open("app.js").use { it.readBytes() } }
    private val manifest by lazy { assets.open("domport.requires.json").use { it.readBytes() } }
    private val digest by lazy { sha256(app) }
    private val container by lazy { FrameLayout(this) }
    private var current: Case? = null
    private var started = false
    private var finished = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(container)
    }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || started) return
        started = true
        container.post {
            check(getString(R.string.tested_sha) == getString(dev.domport.R.string.domport_build_sha))
            event("setup","execution-start",1, data = JSONObject().put("manifestSha256",sha256(manifest)))
            next()
        }
    }

    private fun event(scenario: String, type: String, generation: Long, request: Long? = null,
                      data: JSONObject = JSONObject()) {
        check(Looper.myLooper() == Looper.getMainLooper() && !finished)
        data.put("mainThread",true).put("scenario",scenario)
        events.put(JSONObject().put("sequence", events.length()+1).put("type",type)
            .put("monotonicNs",System.nanoTime().toString()).put("runner",intent.getStringExtra("runner"))
            .put("sha",getString(R.string.tested_sha)).put("bundleSha256",digest)
            .put("device",intent.getStringExtra("avdProfile")).put("deviceModel",Build.MODEL)
            .put("osBuild",Build.FINGERPRINT).put("origin","https://example.test")
            .put("surfaceId","7").put("generation",generation.coerceAtLeast(1).toString())
            .put("requestId",request?.toString() ?: JSONObject.NULL).put("elementId",JSONObject.NULL)
            .put("engine","domport").put("adapter","android-view").put("data",data))
    }
    private fun save(error: String?) {
        if (finished) return
        event("complete","execution-complete",1,data = JSONObject()
            .put("exit", if (error == null) 0 else 1).put("error",error ?: JSONObject.NULL))
        finished = true
        val tmp = File(filesDir,"runtime.tmp")
        tmp.writeText(events.toString())
        check(tmp.renameTo(File(filesDir,"runtime.json")))
    }
    private fun next() {
        if (finished) return
        container.removeAllViews()
        if (!pending.hasNext()) { save(null); return }
        val item = Case(pending.next())
        current = item
        item.start()
        ui.postDelayed({ if (current === item && !finished) save("timeout " + item.mode) }, 12000)
    }

    private inner class Case(val mode: Scenario) : DomportExtensions {
        private val view = DomportView(this@IntegratedTest)
        private val runtime = NativeRuntime(7, ::observe)
        private val held = linkedMapOf<Long, () -> Unit>()
        private val active = mutableSetOf<Long>()
        private val menu = DomportExtensionRegistry(allowTestProbes = mode.probes)
        private val attempts = ArrayDeque<HapticAttempt>()
        private var probes = 0
        private val provider = AndroidExtensions(7, { view.generation }, menu) { null }
        private val manifestBytes = mode.requirements(manifest)
        private var imports = 0
        private var calls = 0
        private var replies = 0
        private var closes = 0
        private var mounts = 0
        private var lateCalls = 0
        private var lateReplies = 0
        private var disposed = false
        private var replied = false
        private var original: Button? = null
        private val observed = mutableSetOf<Pair<Long,Long>>()
        private val access = when (mode) {
            Scenario.permission -> ExtensionAccess.PERMISSION_DENIED
            Scenario.policy -> ExtensionAccess.POLICY_DENIED
            else -> ExtensionAccess.ALLOWED
        }

        fun start() {
            container.addView(view,ViewGroup.LayoutParams.MATCH_PARENT,ViewGroup.LayoutParams.MATCH_PARENT)
            if (mode.haptics) menu.registerHaptics(AndroidHaptics(view, observe = {attempts.addLast(it)}))
            if (mode.probes) menu.registerAndroidProbe(AndroidTestProbe {probes++})
            val methods = JSONArray(provider.methods.map {
                JSONObject().put("id",it.capability).put("major",it.major).put("minor",it.minor)
                    .put("method",it.id).put("scope",it.scope).put("testOnly",it.testOnly)
                    .put("thread","ui")
            })
            event(mode.name,"registry",1,data = JSONObject().put("methods",methods)
                .put("manifestSha256",sha256(manifestBytes)).put("manifest",manifestBytes.decodeToString())
                .put("calls",calls))
            view.onApplied = { mounts++ }
            view.onError = { failure ->
                val button = view.nativeView(2) as? Button
                if (mode.required && failure.code=="domport.load.-11" && imports==1 && view.generation==1L) {
                    event(mode.name,"required-blocked",view.generation,data = JSONObject()
                        .put("code",failure.code).put("mounts",mounts)
                        .put("retained",button === original && button?.text.toString()=="Check extensions"))
                    shutdown()
                } else save(mode.name+" "+failure.code)
            }
            view.attach(runtime,this)
            if (mode.required) runtime.loadScriptForTesting(app) else load()
        }

        private fun load() {
            val registration = provider.methods.map { method ->
                val operation = ExtensionOperation.entries.single { it.capability == method.capability }
                RegisteredExtension(operation,access,method.major.toInt(),method.minor.toInt())
            }
            runtime.loadTrustedExtensionScript(app,manifestBytes,
                TrustedExtensionHost("demo","https://example.test","test",registration,mode.probes))
        }

        override fun submit(request: ExtensionRequest, completion: (ExtensionResponse) -> Unit) {
            if (disposed || request.generation != view.generation) { lateCalls++; return }
            check(request.surfaceId==7L && request.payload.isEmpty() && active.add(request.requestId))
            val probe = request.capability=="domport.android.probe"
            val before = probes
            calls++
            event(mode.name,"native-call",request.generation,request.requestId,
                JSONObject().put("capability",request.capability).put("method",request.methodId)
                    .put("major",request.major).put("argumentBytes",request.payload.size)
                    .put("api", if (probe) "AndroidProbe.ping" else "View.performHapticFeedback"))
            provider.submit(request) { result ->
                if (disposed || request.generation != view.generation) { lateReplies++; return@submit }
                val details = JSONObject().put("capability",request.capability)
                if (probe) {
                    check(probes==before+1)
                    details.put("probeCount",probes)
                } else {
                    val call = attempts.removeFirst()
                    details.put("invoked",call.invoked).put("returned",call.returned ?: JSONObject.NULL)
                        .put("event",call.event).put("time",call.monotonicNs.toString()).put("outcome",call.outcome)
                }
                val payload = (result as? ExtensionResponse.Ok)?.payload?.decodeToString()
                details.put("status", if (payload != null) "ok" else "failed").put("payload",payload ?: "")
                event(mode.name,"native-result",request.generation,request.requestId,details)
                if (mode.delayed) {
                    held[request.requestId] = { completion(result) }
                    if (held.size==3) ui.post {
                        if (mode==Scenario.replacement) load()
                        else ExtensionOperation.entries.forEach {
                            runtime.changeAccess(view.generation,it,ExtensionAccess.PERMISSION_DENIED)
                        }
                    }
                } else {
                    active.remove(request.requestId)
                    completion(result)
                }
            }
        }
        override fun cancel(generation: Long, requestId: Long) {
            provider.cancel(generation,requestId)
            active.remove(requestId)
            event(mode.name,"cancel",generation,requestId)
        }
        override fun close(generation: Long) {
            closes++
            event(mode.name,"close",generation,data = JSONObject().put("pending",active.size))
            provider.close(generation)
            active.clear()
        }
        private fun shutdown() {
            if (disposed) return
            disposed = true
            view.dispose()
        }

        private fun observe(observation: RuntimeObservation) {
            when (observation.type) {
                "extension-complete" -> {
                    replies++
                    if (disposed || replied) lateReplies++
                    event(mode.name,"delivered",observation.generation,
                        (observation.values.getValue("request") as Number).toLong(),JSONObject(observation.values))
                }
                "idle" -> {
                    if (!observed.add(view.generation to view.revision)) return
                    val button = view.nativeView(2) as? Button ?: return save(mode.name+" missing native button")
                    if (imports++ == 0) {
                        original = button
                        if (mode.required) { load(); return }
                        event(mode.name,"imported",view.generation,data = JSONObject()
                            .put("label",button.text.toString()).put("calls",calls))
                        event(mode.name,"invoke",view.generation,data = JSONObject().put("access",access.wire))
                        check(button.performClick())
                    } else {
                        event(mode.name,"js-result",view.generation,data = JSONObject()
                            .put("label",button.text.toString()).put("calls",calls).put("mounts",mounts)
                            .put("sameButton",button===original))
                        if (!mode.delayed) { shutdown(); return }
                        replied = true
                        var offered = 0
                        for (reply in held.values) repeat(2) { reply(); offered++ }
                        val stale = if (mode == Scenario.replacement) {
                            check(original !== button && !original!!.performClick())
                            1
                        } else 0
                        ui.postDelayed({
                            event(mode.name,"late-replies",view.generation,data = JSONObject()
                                .put("offered",offered).put("staleTaps",stale).put("mounts",mounts))
                            shutdown()
                        },100)
                    }
                }
                "closed" -> {
                    if (observation.values["status"] != 0) return save(mode.name+" shutdown failed")
                    event(mode.name,"shutdown",observation.generation,data = JSONObject()
                        .put("lateReplies",lateReplies).put("lateCalls",lateCalls).put("replies",replies)
                        .put("closes",closes).put("views",view.childCount).put("probes",probes))
                    ui.post { next() }
                }
            }
        }
    }
}
