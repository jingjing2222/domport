package dev.domport.rn

import android.widget.FrameLayout
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.Event
import dev.domport.DocumentHost
import dev.domport.DomportRuntime
import dev.domport.DomportView
import dev.domport.HostEvent
import dev.domport.LocalDocument
import dev.domport.NativeRuntime
import java.net.URI

/** The embedder owns the account policy, browser profile and release store. */
interface DomportServices {
    fun runtime(view: DomportView): DomportRuntime = NativeRuntime()
    fun open(host: DocumentHost, appId: String, channel: String?) {
        if (channel != null) throw UnsupportedOperationException("No channel resolver")
        host.open(appId)
    }
    fun lifecycle(view: DomportView, type: String, event: HostEvent, code: String?) = Unit
    fun disposed(view: DomportView) = Unit
}

class DomportPackage(
    private val services: DomportServices = object : DomportServices {},
) : ReactPackage {
    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
        listOf(DocumentManager(services))
}

internal class DocumentManager(private val services: DomportServices) : SimpleViewManager<Container>() {
    override fun getName() = "DomportDocument"
    override fun createViewInstance(context: ThemedReactContext) = Container(context, services)

    @ReactProp(name = "request")
    fun request(view: Container, request: ReadableMap?) {
        if (request != null) view.accept(request)
    }

    override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
        mutableMapOf("topHostEvent" to mapOf("registrationName" to "onHostEvent"))

    override fun onDropViewInstance(view: Container) {
        view.release()
        super.onDropViewInstance(view)
    }
}

private class Lifecycle(surface: Int, view: Int, private val record: WritableMap) :
    Event<Lifecycle>(surface, view) {
    override fun getEventName() = "topHostEvent"
    override fun canCoalesce() = false
    override fun getEventData() = record
}

internal class Container(
    private val react: ThemedReactContext,
    private val services: DomportServices,
) : FrameLayout(react) {
    private val document = DomportView(react)
    private var closed = false
    private var sequence = 0L
    // Fabric fixes this container’s size with Yoga. Android may stop
    // propagating a descendant request when that parent is already dirty.
    // Scroll and editor plans are installed after the last mount, so catch
    // pending work at pre-draw without forcing any idle frame or new batch.
    private val beforeDraw = android.view.ViewTreeObserver.OnPreDrawListener {
        if (!closed && document.isLayoutRequested) layOutDocument()
        true
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        viewTreeObserver.addOnPreDrawListener(beforeDraw)
    }

    override fun onDetachedFromWindow() {
        if (viewTreeObserver.isAlive) viewTreeObserver.removeOnPreDrawListener(beforeDraw)
        super.onDetachedFromWindow()
    }

    private fun layOutDocument() {
        if (width <= 0 || height <= 0) return
        document.measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
        document.layout(0, 0, width, height)
        document.invalidate()
    }

    init {
        addView(document, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        document.attach(services.runtime(document))
        val observe = document.onApplied
        document.onApplied = { event ->
            layOutDocument()
            observe?.invoke(event)
        }
        document.onFirstMount = { emit("mount", it) }
        document.onFirstContentPresented = { emit("presented", it) }
        document.onError = { emit("error", code = it.code) }
    }

    private fun emit(type: String, event: HostEvent? = null, code: String? = null) {
        if (closed && type != "disposed" && type != "receipt") return
        val current = event ?: HostEvent(document.surfaceId, document.generation, document.revision, System.nanoTime())
        services.lifecycle(document, type, current, code)
        val payload = Arguments.createMap().apply {
            putString("type", type)
            putString("sequence", sequence.toString())
            putString("surfaceId", current.surfaceId.toString())
            putString("generation", current.generation.toString())
            putString("revision", current.revision.toString())
            putString("monotonicNs", current.monotonicNs.toString())
            if (code != null) putString("code", code)
        }
        UIManagerHelper.getEventDispatcherForReactTag(react, id)
            ?.dispatchEvent(Lifecycle(UIManagerHelper.getSurfaceId(this), id, payload))
    }

    fun accept(input: ReadableMap) {
        val next = input.getString("sequence")?.toLongOrNull() ?: return
        if (closed || next <= sequence) return
        sequence = next
        try {
            when (input.getString("kind")) {
                "document" -> {
                    val content = requireNotNull(input.getArray("content"))
                    val bytes = ByteArray(content.size()) { i ->
                        val raw = content.getDouble(i)
                        require(raw in 0.0..255.0 && raw.toInt().toDouble() == raw)
                        raw.toInt().toByte()
                    }
                    document.load(LocalDocument(URI.create(input.getString("baseURL")), bytes))
                }
                "url" -> document.loadURL(URI.create(input.getString("url")))
                "app" -> services.open(document, requireNotNull(input.getString("appId")),
                    if (input.hasKey("channel")) input.getString("channel") else null)
                "back" -> document.back()
                "forward" -> document.forward()
                "retry" -> document.retry()
                "cancel" -> document.cancel()
                "dispose" -> {
                    val last = HostEvent(document.surfaceId, document.generation, document.revision, System.nanoTime())
                    release()
                    emit("disposed", last)
                }
                else -> throw IllegalArgumentException("Unknown input")
            }
        } catch (_: UnsupportedOperationException) {
            emit("error", code = "domport.host.unsupported")
        } catch (_: RuntimeException) {
            emit("error", code = "domport.host.invalid")
        } finally {
            emit("receipt")
        }
    }

    fun release() {
        if (closed) return
        closed = true
        if (viewTreeObserver.isAlive) viewTreeObserver.removeOnPreDrawListener(beforeDraw)
        document.dispose()
        removeView(document)
        services.disposed(document)
    }
}
