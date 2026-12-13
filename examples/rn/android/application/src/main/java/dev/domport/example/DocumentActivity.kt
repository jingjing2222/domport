package dev.domport.example

import android.app.Application
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowInsets
import android.view.ViewTreeObserver
import com.facebook.react.ReactActivity
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.facebook.react.shell.MainReactPackage
import com.facebook.react.soloader.OpenSourceMergedSoMapping
import com.facebook.soloader.SoLoader
import dev.domport.DomportView
import dev.domport.HostEvent
import dev.domport.NativeRuntime
import dev.domport.rn.DomportPackage
import dev.domport.rn.DomportServices
import java.io.File
import org.json.JSONObject

open class DomportApplication : Application(), ReactApplication {
    protected open fun services(defaults: DomportServices): DomportServices = defaults
    override val reactHost: ReactHost by lazy {
        getDefaultReactHost(applicationContext, listOf(MainReactPackage(), DomportPackage(
            services(Evidence(File(filesDir, "trace.jsonl")))
        )), useDevSupport = false)
    }

    override fun onCreate() {
        super.onCreate()
        SoLoader.init(this, OpenSourceMergedSoMapping)
        DefaultNewArchitectureEntryPoint.load()
    }
}

class DocumentActivity : ReactActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // On edge-to-edge windows, constrain the actual Fabric root. A child
        // ScrollView can reveal a target only within its measured viewport.
        if (Build.VERSION.SDK_INT >= 35) {
            val content = checkNotNull(findViewById<View>(android.R.id.content))
            val left = content.paddingLeft
            val top = content.paddingTop
            val right = content.paddingRight
            val bottom = content.paddingBottom
            content.setOnApplyWindowInsetsListener { view, insets ->
                val safe = insets.getInsets(WindowInsets.Type.systemBars() or
                    WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                view.setPadding(left + safe.left, top + safe.top, right + safe.right, bottom + safe.bottom)
                insets
            }
            content.requestApplyInsets()
        }
    }

    override fun getMainComponentName() = "DomportExample"
    override fun createReactActivityDelegate() =
        object : DefaultReactActivityDelegate(this, mainComponentName) {
            override fun getLaunchOptions() = Bundle().apply {
                putString("inputJSON", assets.open("input.json").bufferedReader().use { it.readText() })
            }
        }
}

// The evidence stays in app-private storage. The JS host never sees nodes or geometry.
private class Evidence(private val trace: File) : DomportServices {
    private var activeSurface = 0L
    private var activeGeneration = 0L

    private fun record(view: DomportView, type: String, generation: Long = view.generation,
                       time: Long = System.nanoTime(), values: Map<String, Any> = emptyMap()) {
        if (view.surfaceId > 0) activeSurface = view.surfaceId
        if (generation > 0) activeGeneration = generation
        trace.appendText(JSONObject(values).apply {
            put("type", type)
            put("surfaceId", activeSurface.toString())
            put("host", System.identityHashCode(view))
            put("generation", activeGeneration)
            put("monotonicNs", time.toString())
        }.toString() + "\n")
    }

    override fun runtime(view: DomportView): NativeRuntime {
        var measured: Long? = null
        view.onTap = { record(view, "tap", it.generation, it.monotonicNs, mapOf("node" to it.viewId)) }
        view.onApplied = { event ->
            val id = measured
            if (id != null) {
                val child = view.nativeView(id)
                if (child != null) {
                    val observer = view.viewTreeObserver
                    observer.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
                        override fun onPreDraw(): Boolean {
                            if (observer.isAlive) observer.removeOnPreDrawListener(this)
                            if (view.generation != event.generation || view.nativeView(id) !== child) return true
                            val xy = IntArray(2)
                            child.getLocationOnScreen(xy)
                            val scale = view.resources.displayMetrics.density
                            record(view, "frame", values = mapOf("revision" to event.revision,
                                "node" to id, "identity" to System.identityHashCode(child),
                                "x" to xy[0], "y" to xy[1], "pxWidth" to child.width,
                                "pxHeight" to child.height, "width" to child.width / scale,
                                "height" to child.height / scale, "scale" to scale))
                            return true
                        }
                    })
                }
            }
        }
        return NativeRuntime { e ->
            if (e.type == "width-read") measured = e.values["node"] as Long
            if (e.type == "loaded") measured = null
            if (e.type in setOf("width-read", "closed", "loaded", "ack")) {
                record(view, e.type, e.generation, e.monotonicNs, e.values)
            }
        }
    }

    override fun lifecycle(view: DomportView, type: String, event: HostEvent, code: String?) {
        record(view, type, event.generation, event.monotonicNs,
            mapOf("revision" to event.revision, "code" to (code ?: "")))
    }

    override fun disposed(view: DomportView) {
        record(view, "removed", values = mapOf("detached" to (view.parent == null), "children" to view.childCount))
    }
}
