package dev.domport

import android.app.Activity
import android.app.Application
import android.os.Bundle
import java.lang.ref.WeakReference
import org.json.JSONObject

internal object AppNative {
    @JvmStatic external fun command(handle: Long, open: Boolean, payload: ByteArray): Int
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

    fun register(data: ByteArray): String {
        require(data.size in 1..(128 shl 10))
        val name = JSONObject(data.decodeToString(throwOnInvalidSequence = true)).get("app")
        require(name is String && name.isNotEmpty() && names.add(name)) { "Invalid native registration" }
        return name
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
