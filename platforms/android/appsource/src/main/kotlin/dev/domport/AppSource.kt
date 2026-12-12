package dev.domport

import android.app.Activity
import android.app.Application
import android.os.Bundle
import java.lang.ref.WeakReference
import org.json.JSONObject

internal object AppNative {
    @JvmStatic external fun command(handle: Long, open: Boolean, payload: ByteArray): Int
    @JvmStatic external fun owner(handle: Long, generation: Long, outcome: IntArray): ByteArray?
    @JvmStatic external fun presented(handle: Long, generation: Long, revision: Long, ns: Long): Int
    @JvmStatic external fun background(handle: Long, generation: Long): Int
}

/** The host admits identifiers on the UI thread. Rust authorizes the full
 * registration on the document thread before the first entry can commit. */
internal class AppRegistration(view: DomportView, private val background: (Long) -> Unit) :
    Application.ActivityLifecycleCallbacks {
    private val host = WeakReference(view)
    private val application = view.context.applicationContext as Application
    private val names = mutableSetOf<String>()

    init { application.registerActivityLifecycleCallbacks(this) }

    fun register(data: ByteArray): TrustedExtensionHost {
        require(data.size in 1..(128 shl 10))
        val config = JSONObject(data.decodeToString(throwOnInvalidSequence = true))
        val methods = config.getJSONArray("registrations")
        val registrations = List(methods.length()) { index ->
            val entry = methods.getJSONObject(index)
            val operation = ExtensionOperation.entries.singleOrNull {
                it.capability == entry.getString("capability") && entry.getInt("id") == 1
            } ?: throw IllegalArgumentException("Unknown method")
            val access = when (entry.getString("access")) {
                "allowed" -> ExtensionAccess.ALLOWED
                "permissionDenied" -> ExtensionAccess.PERMISSION_DENIED
                "policyDenied" -> ExtensionAccess.POLICY_DENIED
                else -> throw IllegalArgumentException("Unknown access")
            }
            RegisteredExtension(operation, access, entry.getInt("major"), entry.getInt("minor"))
        }
        val principal = TrustedExtensionHost(config.getString("app"), config.getString("origin"),
            config.getString("account"), registrations)
        require(principal.app.isNotEmpty() && names.add(principal.app)) { "Invalid native registration" }
        return principal
    }
    fun failed(name: String) { names.remove(name) }
    fun accepts(name: String) = name in names
    fun dispose() {
        application.unregisterActivityLifecycleCallbacks(this)
        names.clear()
        host.clear()
    }

    override fun onActivityStopped(activity: Activity) {
        val view = host.get() ?: return
        if (!activity.isChangingConfigurations && view.rootView === activity.window.decorView &&
            view.generation > 0) background(view.generation)
    }
    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
}
