package dev.domport.example

import android.app.Activity
import android.os.Looper
import android.widget.Button
import android.widget.TextView
import dev.domport.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    BridgeProbe(activity, host, status)

// A controlled provider exercises the JNI job transport and JS Promise results.
// It cannot assess OS feedback. Native implementation evidence belongs to the
// extension tests and to the real provider in the shared-bundle UI test.
private class BridgeProbe(val activity: Activity, val host: DomportView, val status: TextView) :
    PlaygroundSession, DomportExtensions {
    override val title = "Extension queue test"
    private val runtime = NativeRuntime(observe = ::observe)
    private val app = activity.assets.open("app.js").use { it.readBytes() }
    private val manifest = activity.assets.open("domport.requires.json").use { it.readBytes() }
    private val log = JSONArray()
    private val requests = mutableListOf<Pair<ExtensionRequest, (ExtensionResponse) -> Unit>>()
    private var failure: String? = null
    private var disposed = false
    private fun event(type: String, value: Any) {
        check(Looper.getMainLooper() == Looper.myLooper())
        log.put(JSONObject().put("type", type).put("generation", host.generation)
            .put("revision", host.revision).put("value", value))
    }
    private val authority = TrustedExtensionHost("demo", "https://app.example", "test",
        listOf(RegisteredExtension(ExtensionOperation.SELECTION, ExtensionAccess.ALLOWED),
            RegisteredExtension(ExtensionOperation.ANDROID_PROBE, ExtensionAccess.ALLOWED)),
        allowTestProbes = true)
    private fun load() = runtime.loadTrustedExtensionScript(app, manifest, authority)
    override fun start() {
        host.onError = { failure = it.code; finish() }
        host.attach(runtime, this)
        load()
    }
    override fun submit(request: ExtensionRequest, completion: (ExtensionResponse) -> Unit) {
        check(host.generation == request.generation && host.surfaceId == request.surfaceId)
        check(request.payload.isEmpty() && request.major == 1 && request.methodId == 1)
        event("request", JSONObject().put("capability", request.capability).put("id", request.requestId))
        requests += request to completion
        if (requests.size % 3 != 0) return
        val group = requests.takeLast(3)
        val ok = ExtensionResponse.Ok(byteArrayOf())
        when (requests.size) {
            3 -> {
                group[1].second(ExtensionResponse.Failed("haptics.setting"))
                group[1].second(ok) // must not settle twice
                group[2].second(ExtensionResponse.Ok("단말".toByteArray()))
                Thread { group[0].second(ok) }.start()
            }
            6 -> {
                runtime.changeAccess(request.generation, ExtensionOperation.SELECTION,
                    ExtensionAccess.PERMISSION_DENIED)
                group[0].second(ok)
                group[1].second(ok)
                group[2].second(ExtensionResponse.Cancelled)
            }
            9 -> runtime.loadScriptForTesting(app)
            else -> error("Unexpected request")
        }
    }
    override fun cancel(generation: Long, requestId: Long) = event("cancel", requestId)
    override fun close(generation: Long) = event("retire", generation)
    private fun observe(observation: RuntimeObservation) {
        when (observation.type) {
            "extension-complete" -> event("completion", JSONObject(observation.values))
            "idle" -> {
                val button = host.nativeView(2) as Button
                event("title", button.text.toString())
                when (host.generation to host.revision) {
                    1L to 1L, 1L to 2L, 2L to 1L, 3L to 1L -> button.performClick()
                    1L to 3L -> runtime.loadScriptForTesting(app)
                    2L to 2L -> load()
                    4L to 1L -> {
                        requests.takeLast(3).forEach { it.second(ExtensionResponse.Ok(byteArrayOf())) }
                        button.performClick()
                    }
                    4L to 2L -> finish()
                    else -> error("Unexpected frame")
                }
            }
            "closed" -> {
                event("closed", observation.values.getValue("status"))
                val digest = MessageDigest.getInstance("SHA-256").digest(app).joinToString("") { "%02x".format(it) }
                val data = JSONObject().put("events", log).put("bundleSha256", digest)
                    .put("sha", activity.getString(dev.domport.R.string.domport_build_sha))
                    .put("error", failure ?: JSONObject.NULL).put("children", host.childCount)
                val file = File(activity.filesDir, "bridge.json")
                val temp = File(activity.filesDir, "bridge.tmp")
                temp.writeText(data.toString())
                check(temp.renameTo(file))
                status.text = "Extension queue test complete"
            }
        }
    }
    override fun finish() {
        if (disposed) return
        disposed = true
        host.dispose()
    }
}
