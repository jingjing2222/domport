package dev.domport.rn

import dev.domport.DocumentHost
import dev.domport.DomportLaunchObserver
import dev.domport.DomportRuntime
import dev.domport.DomportView
import dev.domport.HostEvent
import dev.domport.NativeRuntime
import org.json.JSONObject
import java.util.IdentityHashMap

/** A registration is fixed by the native host. The config, account, crash
 * receipt and logs never travel through React props or web JavaScript. */
class RegisteredApps(
    private val services: DomportServices,
    private val app: String,
    private val channel: String,
    private val observer: DomportLaunchObserver? = null,
    private val confirmedCrash: (() -> String?)? = null,
    private val config: () -> ByteArray,
) : DomportServices {
    private class Binding(val runtime: NativeRuntime, var registered: Boolean = false)
    private val hosts = IdentityHashMap<DomportView, Binding>()
    var didPresent: ((DomportView, NativeRuntime, HostEvent) -> Unit)? = null

    override fun runtime(view: DomportView): DomportRuntime = services.runtime(view).also { runtime ->
        if (runtime is NativeRuntime) hosts[view] = Binding(runtime)
    }

    override fun open(host: DocumentHost, appId: String, channel: String?) {
        require(host is DomportView && appId == app && (channel == null || channel == this.channel))
        val binding = requireNotNull(hosts[host])
        if (!binding.registered) {
            val data = config().copyOf()
            val body = JSONObject(data.decodeToString(throwOnInvalidSequence = true))
            require(body.getString("app") == app && body.getString("channel") == this.channel)
            val crash = confirmedCrash?.invoke()
            observer?.let { binding.runtime.observeStartup(it) }
            try { binding.runtime.registerApp(data) } finally { data.fill(0) }
            crash?.let { binding.runtime.confirmStartupCrash(app, it) }
            binding.registered = true
        }
        host.open(app)
    }

    /** Forward the embedding process's actual background transition. */
    fun documentDidEnterBackground() {
        hosts.values.filter { it.registered }.forEach { it.runtime.documentDidEnterBackground() }
    }
    override fun lifecycle(view: DomportView, type: String, event: HostEvent, code: String?) {
        services.lifecycle(view, type, event, code)
        val binding = hosts[view]
        if (type == "presented" && binding?.registered == true) didPresent?.invoke(view, binding.runtime, event)
    }
    override fun disposed(view: DomportView) {
        hosts.remove(view)
        services.disposed(view)
    }
}
