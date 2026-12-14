package dev.domport.example

import android.app.Activity
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import dev.domport.*
import java.io.File
import java.net.URI
import org.json.JSONArray
import org.json.JSONObject

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    URLSession(activity, host, status)

private class URLSession(val activity: Activity, val host: DomportView, val control: TextView) :
    PlaygroundSession, DomportExtensions {
    override val title = "Native URL navigation"
    private val config = JSONObject(activity.assets.open("navigation.json").bufferedReader().use { it.readText() })
    private val runtime = NativeRuntime(observe = ::observe)
    private val output = File(activity.filesDir, "navigation.json")
    private val log = JSONArray()
    private val replies = mutableListOf<(ExtensionResponse) -> Unit>()
    private var initialTap: NativeTap? = null
    private var presented = 0L
    private var complete = 0L
    private var pages = 0
    private var phase = "loading"
    private var retired = false
    private var failed = false
    private var before: View? = null

    private fun event(type: String, vararg fields: Pair<String, Any>) {
        check(Looper.myLooper() == Looper.getMainLooper())
        val row = JSONObject().put("type", type).put("generation", host.generation)
            .put("revision", host.revision).put("timeNs", System.nanoTime().toString())
        fields.forEach { (name, value) -> row.put(name, value) }
        log.put(row)
        val tmp = File(output.parentFile, "navigation.tmp")
        tmp.writeText(log.toString())
        check(tmp.renameTo(output))
    }

    private fun inventory(): JSONArray {
        val views = JSONArray()
        fun visit(value: View) {
            val position = IntArray(2)
            value.getLocationOnScreen(position)
            val text = if (value is TextView) value.text.toString() else ""
            views.put(JSONObject().put("class", value.javaClass.name).put("text", text)
                .put("x", position[0]).put("y", position[1]).put("w", value.width).put("h", value.height))
            if (value is ViewGroup) for (i in 0 until value.childCount) visit(value.getChildAt(i))
        }
        visit(control)
        visit(host)
        return views
    }

    private fun ready(value: String) {
        if (failed) return
        phase = value
        control.text = value
        control.postOnAnimation {
            if (phase == value && !failed) event("ready", "phase" to value, "views" to inventory())
        }
    }

    private fun gate() {
        if (presented != host.generation || presented == 0L) return
        if (presented == 1L && replies.size == 2) { ready("trusted"); return }
        if (complete == presented) {
            complete = 0L
            pages++
            if (pages == 6 || pages == 7) before = host.getChildAt(0)
            if (pages == 9) {
                val generation = host.generation
                host.postDelayed({
                    check(generation == host.generation)
                    ready("shown9")
                }, 1200)
            } else ready("shown" + pages)
        }
    }

    private fun start(path: String) = host.loadURL(URI(config.getString("baseUrl") + path))

    private fun waitForRequest(order: Int, deadline: Long) {
        if (failed || phase != "waiting") return
        if (File(activity.filesDir, "slow-" + config.getString("nonce") + "-$order").isFile) {
            event("in-flight", "order" to order)
            if (order == 1) host.cancel() else start("/folder/home")
        } else {
            check(System.nanoTime() < deadline) { "Server did not receive navigation $order" }
            host.postDelayed({ waitForRequest(order, deadline) }, 25)
        }
    }

    private fun action() {
        val old = phase
        phase = "waiting"
        control.text = phase
        event("action", "phase" to old)
        when (old) {
            "trusted" -> start("/start")
            "shown2", "shown4" -> host.back()
            "shown3" -> host.forward()
            "shown6", "shown8" -> {
                start("/slow")
                waitForRequest(if (old == "shown6") 1 else 2, System.nanoTime() + 12_000_000_000L)
            }
            "cancelled" -> start("/no-content")
            "empty" -> start("/download")
            "download" -> start("/missing")
            "shown7" -> start("/fail-once")
            "failed" -> host.retry()
            "shown9" -> { finish(); host.dispose() }
            else -> error("Unexpected action " + old)
        }
    }

    override fun start() {
        host.onError = { failed = true; event("error", "code" to it.code) }
        host.onFirstMount = { event("mount", "clock" to it.monotonicNs.toString()) }
        host.onFirstContentPresented = {
            event("frame", "clock" to it.monotonicNs.toString(), "views" to inventory())
            presented = it.generation
            gate()
        }
        host.onTap = {
            event("tap", "id" to it.viewId)
            if (initialTap == null) initialTap = it
        }
        runtime.onNavigation = ::navigation
        host.attach(runtime, this)
        control.text = phase
        control.setOnClickListener { action() }
        runtime.configureRemote(File(activity.filesDir, "profile").absolutePath, "url",
            config.getString("ca").encodeToByteArray())
        val provider = RegisteredExtension(ExtensionOperation.SELECTION, ExtensionAccess.ALLOWED)
        runtime.loadTrustedExtensionScript(config.getString("trusted").encodeToByteArray(),
            config.getString("manifest").encodeToByteArray(),
            TrustedExtensionHost("urltest", "https://example.test", "url", listOf(provider)))
    }

    private fun preserved(next: String) {
        check(before != null && before === host.getChildAt(0))
        event("preserved", "phase" to next)
        ready(next)
    }

    private fun navigation(value: DomportNavigation) {
        event("navigation", "kind" to value.kind.wire, "request" to value.request,
            "document" to value.generation, "url" to value.url, "http" to value.httpStatus)
        when (value.kind) {
            DomportNavigation.Kind.COMMIT -> {
                if (!retired) {
                    retired = true
                    check(replies.size == 2)
                    replies.forEach { it(ExtensionResponse.Ok(byteArrayOf())) }
                    event("late", "count" to replies.size)
                }
                if (pages == 1) {
                    runtime.click(checkNotNull(initialTap))
                    start("/folder/next#held")
                }
            }
            DomportNavigation.Kind.COMPLETE -> { complete = value.generation; gate() }
            DomportNavigation.Kind.FRAGMENT -> when {
                pages != 1 -> ready("fragment")
                value.url.endsWith("#held") -> host.back()
                else -> check(value.url.endsWith("/folder/next"))
            }
            DomportNavigation.Kind.CANCELLED -> if (pages == 6) preserved("cancelled")
            DomportNavigation.Kind.NO_CONTENT -> preserved("empty")
            DomportNavigation.Kind.DOWNLOAD -> preserved("download")
            DomportNavigation.Kind.FAILED -> preserved("failed")
            DomportNavigation.Kind.START -> Unit
            DomportNavigation.Kind.DOWNLOADING -> error("App acquisition during URL navigation")
        }
    }
    private fun observe(value: RuntimeObservation) {
        when (value.type) {
            "extension-complete" -> event("unexpected-completion")
            "stale-input" -> event("stale", "old" to value.values.getValue("oldGeneration"))
            "closed" -> event("closed", "status" to value.values.getValue("status"))
        }
    }

    override fun submit(request: ExtensionRequest, completion: (ExtensionResponse) -> Unit) {
        event("grant", "name" to request.capability)
        replies.add(completion)
        gate()
    }
    override fun close(generation: Long) { event("retire", "old" to generation) }
    override fun cancel(generation: Long, requestId: Long) { event("revoke", "old" to generation) }
    override fun finish() {
        event("dispose")
        control.setOnClickListener(null)
    }
}
