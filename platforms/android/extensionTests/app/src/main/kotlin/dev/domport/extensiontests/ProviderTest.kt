package dev.domport.extensiontests

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.widget.TextView
import dev.domport.*
import dev.domport.extensions.*
import dev.domport.generated.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

class ProviderTest : Activity() {
    private var ran = false
    private lateinit var label: TextView
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        label = TextView(this).apply { text = "Testing Android feedback"; gravity = 17 }
        setContentView(label)
    }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || ran) return
        ran = true
        label.post {
            val record = JSONObject().put("sha", getString(R.string.tested_sha))
                .put("model", Build.MODEL).put("osBuild", Build.FINGERPRINT)
                .put("sdk", Build.VERSION.SDK_INT).put("physicalObservation", "NOT RUN")
            runCatching { test(record) }.onFailure {
                record.put("failure", it.stackTraceToString())
            }
            val tmp = File(filesDir, "record.tmp")
            tmp.writeText(record.toString())
            check(tmp.renameTo(File(filesDir, "record.json")))
            label.text = if (record.has("failure")) "Test failed" else "Provider checks complete"
        }
    }

    private fun test(record: JSONObject) {
        check(label.isAttachedToWindow && label.hasWindowFocus())
        val calls = JSONArray()
        val replies = JSONArray()
        var probes = 0
        val probe = AndroidTestProbe { probes++ }
        check(runCatching { DomportExtensionRegistry().registerAndroidProbe(probe) }.isFailure)
        val registry = DomportExtensionRegistry(allowTestProbes = true)
        registry.registerAndroidProbe(probe)
        var permission = true
        val haptics = AndroidHaptics(label, { permission }) { attempt ->
            calls.put(JSONObject().put("event", attempt.event)
                .put("api", "View.performHapticFeedback").put("invoked", attempt.invoked)
                .put("returned", attempt.returned ?: JSONObject.NULL).put("outcome", attempt.outcome)
                .put("monotonicNs", attempt.monotonicNs.toString()))
        }
        registry.registerHaptics(haptics)
        check(runCatching { registry.registerHaptics(haptics) }.isFailure)
        var generation = 41L
        var denial: DomportDenial? = null
        val provider = AndroidExtensions(7, { generation }, registry) { denial }
        val methods = provider.methods
        record.put("registered", JSONArray(methods.map {
            JSONObject().put("capability", it.capability).put("major", it.major)
                .put("minor", it.minor).put("method", it.id).put("testOnly", it.testOnly)
                .put("scope", it.scope)
        }))
        fun send(id: Long, name: String = "domport.haptics", major: Int = 1,
                 surface: Long = 7, doc: Long = 41, bytes: ByteArray = byteArrayOf()) {
            val request = ExtensionRequest(surface, doc, id, name, major, 1, bytes)
            provider.submit(request) {
                val outcome = when (it) {
                    is ExtensionResponse.Ok -> if (it.payload.isEmpty()) "ok" else String(it.payload)
                    is ExtensionResponse.Failed -> it.code
                    ExtensionResponse.PolicyDenied -> "policy"
                    ExtensionResponse.PermissionDenied -> "permission"
                    ExtensionResponse.Cancelled -> "cancelled"
                    ExtensionResponse.Incompatible -> "incompatible"
                    ExtensionResponse.Unsupported -> "unsupported"
                }
                replies.put(JSONObject().put("id", id).put("capability", name).put("outcome", outcome))
            }
        }
        send(1); send(2)
        check(calls.length() == 2)
        send(2) // duplicate
        send(3, "domport.android.probe")
        send(4, "domport.ios.probe")
        send(5, major = 2)
        send(6, bytes = byteArrayOf(1))
        denial = DomportDenial.POLICY
        send(7)
        denial = DomportDenial.PERMISSION
        send(8)
        denial = null
        send(9, surface = 10)
        send(10, doc = 42)
        check(calls.length() == 2 && probes == 1 && replies.length() == 8)
        // Recheck inside the implementation after dispatch authorization.
        permission = false
        send(11)
        permission = true
        label.isHapticFeedbackEnabled = false
        send(12)
        label.isHapticFeedbackEnabled = true
        provider.close(41)
        send(13)
        generation++
        send(14, doc = generation, name = "domport.android.probe")
        provider.close(generation)
        send(15, doc = generation)
        check(calls.length() == 4 && probes == 2 && replies.length() == 11)
        var detached: HapticAttempt? = null
        val detachedResult = AndroidHaptics(TextView(this), observe = { detached = it }).selectionChanged()
        check(detachedResult == NativeResult.Failed("haptics.execution"))
        check(detached?.invoked == false && detached?.returned == null)
        record.put("detachedInvoked", detached?.invoked)
        lateinit var reentrant: AndroidExtensions
        var delivered = false
        reentrant = AndroidExtensions(7, { 46 }, registry) {
            reentrant.cancel(46, 19)
            null
        }
        reentrant.submit(ExtensionRequest(7,46,19,"domport.haptics",1,1,byteArrayOf())) {
            delivered = true
        }
        check(!delivered && calls.length() == 4)
        record.put("cancelledInPolicyDelivered", delivered)
        record.put("calls", calls).put("replies", replies).put("androidProbes", probes)
            .put("controlledClassifications", JSONArray(FeedbackChecks.run()))
    }
}
