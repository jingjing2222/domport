package dev.domport.example

import android.content.Context
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Choreographer
import android.view.WindowInsets
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.TextView
import dev.domport.*
import java.io.File
import java.net.URI
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

// Runs only in the disposable acceptance build. Commands never enter a web
// realm. All information about the document comes from the read-only C call.
class RemoteControl(private val host: DomportView, private val runtime: NativeRuntime,
                    private val kind: String, private val layoutCount: () -> Int = { -1 }) {
    private val dir = host.context.filesDir
    private val input = File(dir,"command")
    private val output = File(dir,"response")
    private val rows = JSONArray()
    private var stopped = false
    private var configured = false
    private var applied = 0
    private var sequence = 0L
    private var session = ""
    private var operation = ""
    private val owner = UUID.randomUUID().toString()
    private val main = Handler(Looper.getMainLooper())

    private fun envelope(data: JSONObject) = data.put("session",session).put("op",operation)
        .put("owner",owner).put("id",sequence)

    private fun progress(stage: String) {
        val tmp = File(dir,"progress.tmp")
        tmp.writeText(envelope(JSONObject()).put("stage",stage).toString())
        check(tmp.renameTo(File(dir,"progress")))
    }

    private fun event(type: String, vararg fields: Pair<String,Any>) {
        val row = JSONObject().put("type",type).put("generation",host.generation)
            .put("revision",host.revision).put("timeNs",System.nanoTime().toString())
        fields.forEach { (key,value) -> row.put(key,value) }
        rows.put(row)
    }

    fun listen() {
        val prior = host.onApplied
        host.onApplied = { applied++; prior?.invoke(it) }
        val oldMount = host.onFirstMount
        val oldFrame = host.onFirstContentPresented
        val oldTap = host.onTap
        val oldError = host.onError
        val oldNavigation = runtime.onNavigation
        host.onFirstMount = { event("mount","clock" to it.monotonicNs.toString()); oldMount?.invoke(it) }
        host.onFirstContentPresented = {
            event("present","clock" to it.monotonicNs.toString(),"views" to host.creationCount)
            oldFrame?.invoke(it)
        }
        host.onTap = { tap ->
            // A tap on link text can originate on a child view. Capture the
            // actual native path, without its labels or editable contents.
            val path = JSONArray()
            var current = host.nativeView(tap.viewId)
            while (current != null && current !== host) {
                path.put(System.identityHashCode(current))
                current = current.parent as? View
            }
            check(current === host)
            event("tap","id" to tap.viewId,"path" to path)
            oldTap?.invoke(tap)
        }
        host.onError = { event("error","code" to it.code); oldError?.invoke(it) }
        runtime.onNavigation = {
            event("navigation","kind" to it.kind.wire,"request" to it.request,
                "document" to it.generation,"http" to it.httpStatus)
            oldNavigation?.invoke(it)
        }
        event("attached","kind" to kind)
        poll()
    }

    fun stop() { stopped = true }

    private fun poll() {
        if (stopped) return
        if (!input.isFile) {
            main.postDelayed({ poll() },20)
            return
        }
        try {
            val request = JSONObject(input.readText())
            check(input.delete())
            val prior = sequence
            sequence = request.getLong("id")
            operation = request.getString("op")
            if (operation == "hello") {
                check(session.isEmpty())
                session = request.getString("session")
            }
            check(sequence > prior && request.getString("session") == session)
            check(operation == "hello" || request.getString("owner") == owner)
            progress("taken")
            command(request)
        } catch (e: Exception) { failure(e) }
    }

    private fun failure(e: Exception) {
        // No exception messages or input values. Form content can be private.
        respond(JSONObject().put("error",e.javaClass.simpleName)
            .put("line",e.stackTrace.firstOrNull { it.className.contains("RemoteControl") }?.lineNumber))
    }

    private fun respond(reply: JSONObject = JSONObject()) {
        if (stopped && operation != "dispose") return
        envelope(reply).put("generation",host.generation).put("revision",host.revision)
            .put("kind",kind).put("events",rows).put("created",host.creationCount)
            .put("nativeClass",host.javaClass.name).put("width",host.width).put("height",host.height)
            .put("layoutPasses",layoutCount()).put("batches",applied)
            .put("timestamp",System.nanoTime().toString())
        val tmp = File(dir,"response.tmp")
        progress("reply")
        tmp.writeText(reply.toString())
        check(tmp.renameTo(output))
        if (!stopped) main.post { poll() }
    }

    fun configure(request: JSONObject) {
        check(!configured)
        val account = request.getString("profile")
        require(account.matches(Regex("[a-z0-9]{1,64}")))
        val profile = File(dir,"profiles/" + account)
        val root = request.optString("ca").takeIf { it.isNotEmpty() }?.encodeToByteArray()
        runtime.configureRemote(profile.absolutePath,account,root,request.getBoolean("scripting"))
        configured = true
    }

    private fun command(request: JSONObject) {
        val op = request.getString("op")
        when (op) {
            "hello" -> Unit
            "redraw" -> {
                // An invalidation should draw existing bounds without
                // requesting another layout or delivering a mount batch.
                fun frame(remaining: Int) {
                    if (remaining == 0) return respond()
                    host.invalidate()
                    host.postOnAnimation { frame(remaining - 1) }
                }
                frame(8)
                return
            }
            "open" -> {
                if (!configured) configure(request)
                host.loadURL(URI(request.getString("url")))
            }
            "back" -> host.back()
            "forward" -> host.forward()
            "retry" -> host.retry()
            "cancel" -> host.cancel()
            "inspect" -> {
                progress("queued")
                runtime.inspectRemote(request.getJSONObject("query").toString().encodeToByteArray(), ::progress) { data ->
                    if (stopped) return@inspectRemote
                    try {
                        progress("main")
                        val reply = JSONObject()
                        if (data != null) {
                            val snapshot = JSONObject(data.decodeToString())
                            // Keep only the version numbers when a UI commit overtakes the read.
                            reply.put("observedGeneration",snapshot.getLong("generation"))
                            reply.put("observedRevision",snapshot.getLong("revision"))
                            if (snapshot.getLong("generation") == host.generation &&
                                snapshot.getLong("revision") == host.revision) {
                                reply.put("page",snapshot)
                                decorate(snapshot)
                            }
                        }
                        respond(reply)
                    } catch (e: Exception) { failure(e) }
                }
                return
            }
            "reveal" -> {
                reveal(request)
                return
            }
            "edit" -> {
                val editor = target(request) as EditText
                check(System.identityHashCode(editor) == request.getInt("handle"))
                check(editor.isAttachedToWindow && editor.hasWindowFocus() && editor.isFocused)
                val connection = checkNotNull(editor.onCreateInputConnection(EditorInfo()))
                check(connection.setSelection(0,editor.length()))
                check(connection.commitText(request.getString("value"),1))
                check(editor.text.toString() == request.getString("value"))
                event("edit","id" to request.getLong("node"))
                finishEdit(editor)
                return
            }
            "dispose" -> { host.dispose(); stopped = true }
            else -> error("Unknown command")
        }
        respond()
    }

    // InputConnection.commitText completes before the keyboard animation.
    // Wait for the visible viewport and window position to settle. Otherwise
    // the next physical tap can be swallowed by the closing IME or hit the
    // pre-resize coordinates. Never retry an activation.
    private fun finishEdit(editor: EditText) {
        val keyboard = host.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        val deadline = SystemClock.uptimeMillis() + 6000
        val origin = IntArray(2)
        var previous: List<Int>? = null
        var stable = 0
        var lastHide = 0L
        fun frame() {
            if (stopped) return
            val now = SystemClock.uptimeMillis()
            if (now >= deadline) return failure(IllegalStateException("IME did not settle"))
            val insets = host.rootWindowInsets
            val visible = insets == null || insets.isVisible(WindowInsets.Type.ime()) ||
                insets.getInsets(WindowInsets.Type.ime()).bottom > 0
            if (lastHide == 0L || (visible && now - lastHide > 400)) {
                keyboard.hideSoftInputFromWindow(editor.windowToken, 0)
                lastHide = now
            }
            val bounds = Rect()
            host.getWindowVisibleDisplayFrame(bounds)
            host.getLocationOnScreen(origin)
            val size = listOf(origin[0], origin[1], host.width, host.height, bounds.top, bounds.bottom)
            stable = if (!visible && previous == size && !host.isLayoutRequested &&
                !editor.isLayoutRequested && now - lastHide >= 250) stable + 1 else 0
            previous = size
            if (stable >= 3) {
                event("ime-hidden","frames" to stable,"height" to host.height)
                respond()
            } else host.postOnAnimation { frame() }
        }
        host.postOnAnimation { frame() }
    }

    private fun placed(view: View): Boolean {
        var current = view
        while (true) {
            if (!current.isAttachedToWindow || !current.isLaidOut || current.isInLayout ||
                current.isLayoutRequested || current.width <= 0 || current.height <= 0) return false
            if (current === host) return true
            current = current.parent as? View ?: return false
        }
    }

    // The Fabric parent can finish layout after the node is attached.
    // Keep the same native target throughout and send one scroll request.
    // An off-screen child need not be visible to be ready for scrolling.
    private fun reveal(request: JSONObject) {
        val original = target(request)
        val deadline = SystemClock.uptimeMillis() + 1800L
        val frames = Choreographer.getInstance()
        val job = object : Runnable, Choreographer.FrameCallback {
            private var sent = false

            private fun clear() {
                main.removeCallbacks(this)
                frames.removeFrameCallback(this)
            }

            override fun doFrame(frameTimeNanos: Long) = run()
            override fun run() {
                if (stopped) return clear()
                try {
                    check(SystemClock.uptimeMillis() < deadline)
                    val view = target(request)
                    check(view === original)
                    if (placed(view)) {
                        if (sent) {
                            // A large control can be only partly visible. The
                            // next inspection checks its actual window clip.
                            clear()
                            respond()
                            return
                        }
                        sent = true
                        val rect = Rect()
                        view.getDrawingRect(rect)
                        view.requestRectangleOnScreen(rect,true)
                    }
                    frames.postFrameCallback(this)
                } catch (e: Exception) {
                    clear()
                    failure(e)
                }
            }
        }
        main.postAtTime(job,deadline)
        frames.postFrameCallback(job)
    }

    private fun target(request: JSONObject): View {
        check(host.generation == request.getLong("generation"))
        return checkNotNull(host.nativeView(request.getLong("node")))
    }

    private fun decorate(page: JSONObject) {
        val nodes = page.getJSONObject("nodes")
        val window = Rect()
        host.getWindowVisibleDisplayFrame(window)
        val insets = host.rootWindowInsets
        // Use screen coordinates for both the viewport and the visible
        // display, independently of the scroll offset or a node's clip.
        val origin = IntArray(2)
        host.getLocationOnScreen(origin)
        page.put("androidBounds",JSONObject()
            .put("host",JSONArray(listOf(origin[0],origin[1],origin[0]+host.width,origin[1]+host.height)))
            .put("window",JSONArray(listOf(window.left,window.top,window.right,window.bottom))))
        // Login pages can already have the keyboard open when an editor is inspected.
        val active = host.hasWindowFocus() && !host.isLayoutRequested && insets != null
        val ready = active && insets != null &&
            !insets.isVisible(WindowInsets.Type.ime()) && insets.getInsets(WindowInsets.Type.ime()).bottom == 0
        for (selector in nodes.keys()) {
            val node = nodes.optJSONObject(selector) ?: continue
            val view = host.nativeView(node.getLong("id")) ?: continue
            val box = Rect()
            // Android reports the visible rect in scrolled content coordinates.
            // Screen taps must use the portion inside the view's own viewport.
            val local = view.getLocalVisibleRect(box) && run {
                box.offset(-view.scrollX, -view.scrollY)
                box.intersect(0, 0, view.width, view.height)
            }
            val position = IntArray(2)
            view.getLocationOnScreen(position)
            // A child can intersect its scroll parent yet lie under the IME
            // or window chrome. Use the intersection for physical taps.
            val visible = local && box.intersect(window.left-position[0],window.top-position[1],
                window.right-position[0],window.bottom-position[1])
            val native = JSONObject().put("class",view.javaClass.name).put("handle",System.identityHashCode(view))
                .put("ready",ready && !view.isLayoutRequested)
                .put("tapReady",active && placed(view))
                .put("clipped",visible && (box.width()<view.width || box.height()<view.height))
                .put("attached",view.isAttachedToWindow).put("focused",view.isFocused)
                .put("x",position[0]).put("y",position[1]).put("w",view.width).put("h",view.height)
                .put("visible",visible && view.isShown).put("cx",position[0]+box.centerX()).put("cy",position[1]+box.centerY())
            // Only expose editable contents when an explicitly public control was requested.
            if (view is EditText) {
                if (selector == "#root #note") native.put("text",view.text.toString())
            } else if (view is TextView) native.put("text",view.text.toString().take(384))
            node.put("native",native)
        }
        val provider = host.accessibilityNodeProvider
        val traversal = host.accessibilityTraversal()
        val roles = JSONArray()
        for (id in traversal.take(256)) {
            val info = provider?.createAccessibilityNodeInfo(id) ?: continue
            roles.put(JSONObject().put("role",info.className).put("clickable",info.isClickable)
                .put("editable",info.isEditable).put("enabled",info.isEnabled)
                .put("named",!info.text.isNullOrBlank() || !info.contentDescription.isNullOrBlank()))
        }
        page.put("accessibility",roles)
        var webViews = 0
        var views = 0
        fun visit(view: View) {
            views++
            if (view is android.webkit.WebView) webViews++
            if (view is ViewGroup) for (i in 0 until view.childCount) visit(view.getChildAt(i))
        }
        visit(host)
        page.put("viewCount",views).put("webViews",webViews)
    }
}
