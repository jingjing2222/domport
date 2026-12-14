package dev.domport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.os.Looper
import android.util.AttributeSet
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import java.net.URI
import java.nio.ByteBuffer

private class FrameParams(var css: CssFrame = CssFrame(0f, 0f, 0f, 0f)) : FrameLayout.LayoutParams(0, 0, Gravity.LEFT or Gravity.TOP) {
    var clipping = 0
    var absoluteX = 0f
    var absoluteY = 0f
    fun measure(child: View, parent: FrameParams?, scale: Float) {
        val previousX = absoluteX
        val previousY = absoluteY
        val x = parent?.absoluteX ?: 0f
        val y = parent?.absoluteY ?: 0f
        absoluteX = x + css.x
        absoluteY = y + css.y
        val left = pixel(absoluteX, scale)
        val top = pixel(absoluteY, scale)
        leftMargin = left - pixel(x, scale)
        topMargin = top - pixel(y, scale)
        width = pixel(absoluteX + css.width, scale) - left
        height = pixel(absoluteY + css.height, scale) - top
        // A fractional origin change can move a descendant by a whole pixel
        // even when the parent's rounded size and position are unchanged.
        // A reattached subtree can keep its measured size while Android clears
        // isLaidOut on every descendant. Revisit those children even when the
        // cached specs and the CSS origin still match.
        if (!child.isLaidOut || previousX != absoluteX || previousY != absoluteY) child.forceLayout()
        child.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY))
    }
}

/** An explicit SCROLL has one mounted child. The platform's unspecified
 * height would discard the CSS extent of that child. Keep FrameLayout's
 * native placement and scroll handling, and measure both mounted edges. */
private class MountedScrollView(context: Context) : ScrollView(context) {
    init { clipToPadding = false }

    override fun measureChildWithMargins(child: View, widthSpec: Int, widthUsed: Int,
                                         heightSpec: Int, heightUsed: Int) {
        val frame = child.layoutParams as FrameParams
        frame.measure(child, layoutParams as FrameParams, resources.displayMetrics.density)
        // ScrollView counts padding, but ignores child margins when clamping
        // its range. Reserve the signed inset at the far edge so FrameLayout
        // still places the child at its CSS margin, including negative origins.
        if (paddingBottom != frame.topMargin) setPadding(0, 0, 0, frame.topMargin)
    }
}

// The geometry validator bounds absolute edges to one billion physical
// pixels. Extend over that whole interval on a visible axis.
private const val CLIP_LIMIT = 1_000_000_000
internal fun applyCssClip(view: View, axes: Int) {
    if (view is NativeBox) {
        view.cssClipAxes = axes
    } else if (view is ViewGroup) {
        // Keep custom box providers on the same path, including resize.
        view.clipChildren = false
        view.clipToPadding = false
        view.clipBounds = when (axes) {
            1 -> Rect(0, -CLIP_LIMIT, view.width, CLIP_LIMIT)
            2 -> Rect(-CLIP_LIMIT, 0, CLIP_LIMIT, view.height)
            3 -> Rect(0, 0, view.width, view.height)
            else -> null
        }
    }
}

/** CSS supplies parent-relative boxes. Snap edges, rather than rounding widths
 * independently, so adjacent fractional-width boxes share a common edge. */
open class NativeBox @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : ViewGroup(context, attrs) {
    internal var allowsTouches = true
    internal fun placeViewport(viewport: ScrollView, frame: CssFrame) {
        val bounds = FrameParams(frame)
        if (viewport.parent == null) addView(viewport, bounds) else viewport.layoutParams = bounds
    }
    // Canvas clipping alone cannot prevent ViewGroup from dispatching to
    // an oversized child under the border. Keep this contact on the box
    // itself, without intercepting an in-bounds gesture when it later moves.
    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            if (cssClipAxes and 1 != 0 && (event.x < clientEdges.left || event.x >= clientEdges.right)) return true
            if (cssClipAxes and 2 != 0 && (event.y < clientEdges.top || event.y >= clientEdges.bottom)) return true
        }
        return super.onInterceptTouchEvent(event)
    }
    // An enabled descendant still participates when its parent is skipped.
    override fun onTouchEvent(event: MotionEvent): Boolean = allowsTouches && super.onTouchEvent(event)
    init { clipChildren = false; clipToPadding = false }
    internal var cssClient: CssFrame? = null
        set(value) {
            if (field != value) {
                field = value
                requestLayout()
                invalidate()
            }
        }
    // Only descendants are clipped. The owner still paints its full box.
    internal val clientEdges = Rect()
    internal var cssClipAxes: Int = 0
        set(value) {
            if (field != value) {
                field = value
                invalidate()
            }
        }
    override fun dispatchDraw(canvas: Canvas) {
        if (cssClipAxes == 0) {
            super.dispatchDraw(canvas)
            return
        }
        val checkpoint = canvas.save()
        try {
            val x = cssClipAxes and 1 != 0
            val y = cssClipAxes and 2 != 0
            canvas.clipRect(
                if (x) scrollX + clientEdges.left else -CLIP_LIMIT,
                if (y) scrollY + clientEdges.top else -CLIP_LIMIT,
                if (x) scrollX + clientEdges.right else CLIP_LIMIT,
                if (y) scrollY + clientEdges.bottom else CLIP_LIMIT
            )
            super.dispatchDraw(canvas)
        } finally {
            canvas.restoreToCount(checkpoint)
        }
    }
    override fun generateDefaultLayoutParams(): LayoutParams = FrameParams()
    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        setMeasuredDimension(resolveSize(suggestedMinimumWidth, widthSpec), resolveSize(suggestedMinimumHeight, heightSpec))
        val scale = resources.displayMetrics.density
        val owner = layoutParams as? FrameParams ?: (parent as? NativeViewport)?.owner?.layoutParams as? FrameParams
        val client = cssClient
        if (client == null) {
            clientEdges.set(0, 0, measuredWidth, measuredHeight)
        } else {
            val x = owner?.absoluteX ?: 0f
            val y = owner?.absoluteY ?: 0f
            val start = x + client.x
            val top = y + client.y
            clientEdges.set(pixel(start, scale) - pixel(x, scale), pixel(top, scale) - pixel(y, scale),
                pixel(start + client.width, scale) - pixel(x, scale),
                pixel(top + client.height, scale) - pixel(y, scale))
        }
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            val params = child.layoutParams as FrameParams
            params.measure(child, owner, scale)
        }
    }
    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            val p = child.layoutParams as FrameParams
            // A viewport changes the clip origin, not the CSS coordinates
            // used to measure the descendants on its content plane.
            val viewport = parent as? NativeViewport
            val x = p.leftMargin - (viewport?.left ?: 0)
            val y = p.topMargin - (viewport?.top ?: 0)
            child.layout(x, y, x + p.width, y + p.height)
            if (p.clipping != 0 && child !is NativeBox) applyCssClip(child, p.clipping)
        }
    }
}

/** One document surface. Native objects and revisions belong to the main looper. */
class DomportView @JvmOverloads constructor(context: Context, attrs: AttributeSet? = null) :
    NativeBox(context, attrs), DocumentHost {
    private var tree: MountTree? = null
    private val views = mutableMapOf<Long, View>()
    private val params = mutableMapOf<Long, FrameParams>()
    private data class Parked(
        val tree: MountTree, val views: Map<Long, View>, val params: Map<Long, FrameParams>,
        val roots: List<View>, val created: Long, val color: Int,
        val viewports: Map<Long, NativeViewport>,
    )
    private var parked: Parked? = null
    private var runtime: DomportRuntime? = null
    private var extensions: DomportExtensions? = null
    private var disposed = false
    private var presented = false
    private var viewport: HostViewport? = null
    var viewProvider: NativeViewProvider? = null
    var onTap: ((NativeTap) -> Unit)? = null
    var onApplied: ((HostEvent) -> Unit)? = null
    var onScrollObservation: ((ScrollObservation) -> Unit)? = null
    private var scroll: ScrollCoordinator? = null
    private var editors: EditorCoordinator? = null
    private var semantics: DomportAccessibility? = null
    var onAccessibilityObservation: ((AccessibilityObservation) -> Unit)? = null
    val accessibilityFocusedNode: Long? get() = semantics?.focusedNode
    fun accessibilityTraversal(): List<Int> = semantics?.traversal().orEmpty()
    internal fun installAccessibility(plan: AccessibilityPlan) = semantics?.apply(plan)
    override fun getAccessibilityNodeProvider(): android.view.accessibility.AccessibilityNodeProvider? {
        val provider = semantics
        if (provider != null && provider.installed) {
            // Preserve native host-supplied descriptions on nonsemantic views.
            if (provider.hasEntries || views.values.none { it.contentDescription != null }) return provider
        }
        return super.getAccessibilityNodeProvider()
    }
    override fun dispatchHoverEvent(event: MotionEvent): Boolean =
        semantics?.hover(event) == true || super.dispatchHoverEvent(event)
    var onEditorObservation: ((EditorObservation) -> Unit)? = null
    internal fun installEditors(plan: EditorPlan) = editors?.apply(plan)

    override fun dispatchTouchEvent(event: MotionEvent): Boolean =
        scroll?.dispatch(event) { super.dispatchTouchEvent(it) } ?: super.dispatchTouchEvent(event)
    internal fun installInput(plan: InputPlan) = scroll?.apply(plan)
    override var onFirstMount: ((HostEvent) -> Unit)? = null
    override var onFirstContentPresented: ((HostEvent) -> Unit)? = null
    override var onError: ((HostFailure) -> Unit)? = null
    val revision: Long get() = tree?.revision ?: 0
    val generation: Long get() = tree?.generation ?: 0
    val surfaceId: Long get() = tree?.surface ?: 0
    var creationCount: Long = 0
        private set

    private fun mainThread() {
        check(Looper.myLooper() == Looper.getMainLooper()) { "Views require the UI thread" }
    }
    fun attach(port: DomportRuntime, providers: DomportExtensions? = null) {
        mainThread()
        check(!disposed && runtime == null)
        runtime = port
        if (port is NativeRuntime) {
            scroll = ScrollCoordinator(this, port, views)
            editors = EditorCoordinator(this, port, views)
            semantics = DomportAccessibility(this, port)
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
        }
        extensions = providers
        port.attach(this, providers)
        viewport?.let(port::resize)
    }
    fun nativeView(id: Long): View? { mainThread(); return views[id] }
    internal fun anyDocumentView(test: (View) -> Boolean): Boolean {
        mainThread()
        return views.any { (id, view) -> id != 1L && test(view) }
    }
    fun commitGeneration(surface: Long, next: Long) = commitGeneration(surface, next, 0, 0)
    internal fun commitGeneration(surface: Long, next: Long, park: Long, restore: Long) {
        mainThread()
        check(!disposed)
        require(tree == null || (surfaceId == surface && next > generation))
        require(park == 0L || park == generation)
        val incoming = if (restore == 0L) null else requireNotNull(parked).also {
            require(it.tree.surface == surface && it.tree.generation == restore)
        }
        val nextTree = incoming?.tree?.restored(next) ?: MountTree(surface, next)
        val evicted = parked?.takeUnless { it === incoming }
        parked = if (park == 0L) null else Parked(
            requireNotNull(tree), views.filterKeys { it != 1L }, params.toMap(),
            List(childCount) { getChildAt(it) }, creationCount,
            (background as? android.graphics.drawable.ColorDrawable)?.color ?: Color.TRANSPARENT,
            scroll?.park().orEmpty(),
        )
        clearViews(retain = parked != null)
        evicted?.viewports?.values?.forEach { it.discard() }
        views[1] = this
        tree = nextTree
        if (incoming != null) {
            views.putAll(incoming.views)
            params.putAll(incoming.params)
            setBackgroundColor(incoming.color)
            incoming.roots.forEach { addView(it) }
            scroll?.restore(incoming.viewports)
        }
        for ((id, view) in views) installClick(view, id)
        creationCount = incoming?.created ?: 0
        presented = false
    }
    private fun clearViews(retain: Boolean = false) {
        semantics?.clear()
        editors?.clear()
        val viewports = scroll?.clear().orEmpty()
        tree?.let { extensions?.close(it.generation) }
        views.values.forEach { view ->
            // The surface survives document replacement. Android may already
            // have posted a PerformClick to this view for the old document.
            view.cancelPendingInputEvents()
            view.isPressed = false
            view.setOnClickListener(null)
            view.setOnTouchListener(null)
        }
        removeAllViews()
        // Parked roots keep their content planes intact for history
        // restoration. Release the other planes only after window detach.
        if (!retain) viewports.forEach { it.discard() }
        setBackgroundColor(Color.TRANSPARENT)
        params.clear()
        views.clear()
        tree = null
    }
    private fun newView(op: Op.Create): View {
        val view = viewProvider?.create(op.kind, op.id) ?: when (op.kind) {
            ViewKind.BOX -> NativeBox(context)
            ViewKind.TEXT -> TextView(context).apply { includeFontPadding = false }
            ViewKind.IMAGE -> ImageView(context).apply { scaleType = ImageView.ScaleType.FIT_XY }
            ViewKind.EDITOR -> if (editors == null) EditText(context) else DomportEditText(context)
            ViewKind.BUTTON -> Button(context)
            ViewKind.SCROLL -> MountedScrollView(context)
        }
        require(view.parent == null && view !== this)
        if (op.kind == ViewKind.BOX || op.kind == ViewKind.SCROLL) require(view is ViewGroup)
        if (op.kind == ViewKind.IMAGE) require(view is ImageView)
        if (op.kind in listOf(ViewKind.TEXT, ViewKind.BUTTON, ViewKind.EDITOR)) require(view is TextView)
        installClick(view, op.id)
        return view
    }
    private fun installClick(view: View, id: Long) {
        val owner = tree
        var downRevision: Long? = null
        var touch: NativeTap? = null
        view.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { touch = null; downRevision = revision }
                MotionEvent.ACTION_CANCEL -> { touch = null; downRevision = null }
                MotionEvent.ACTION_UP -> {
                    val start = downRevision
                    downRevision = null
                    if (start == null || start != revision || owner !== tree) {
                        view.isPressed = false
                        touch = null
                        return@setOnTouchListener true
                    }
                    val location = IntArray(2)
                    getLocationOnScreen(location)
                    val scale = resources.displayMetrics.density
                    touch = NativeTap(surfaceId, generation, start, id,
                        (event.rawX - location[0]) / scale, (event.rawY - location[1]) / scale,
                        event.eventTime * 1_000_000L)
                }
            }
            false // Keep Android gesture cancellation and accessibility activation.
        }
        view.setOnClickListener {
            if (disposed || tree !== owner || views[id] !== view || !view.isAttachedToWindow || revision == 0L) return@setOnClickListener
            val tap = touch ?: run {
                val position = IntArray(2)
                val origin = IntArray(2)
                view.getLocationOnScreen(position)
                getLocationOnScreen(origin)
                val scale = resources.displayMetrics.density
                NativeTap(surfaceId, generation, revision, id,
                    (position[0] - origin[0] + view.width / 2f) / scale,
                    (position[1] - origin[1] + view.height / 2f) / scale, System.nanoTime())
            }
            touch = null
            if (tap.revision == revision) {
                runtime?.click(tap)
                onTap?.invoke(tap)
            }
        }
    }
    private fun patch(id: Long, props: Props, images: Map<Long, Bitmap>) {
        val view = views.getValue(id)
        props.frame?.let { frame ->
            val p = params.getValue(id)
            p.css = frame
            val density = resources.displayMetrics.density
            p.width = pixel(frame.x + frame.width, density) - pixel(frame.x, density)
            p.height = pixel(frame.y + frame.height, density) - pixel(frame.y, density)
            view.requestLayout()
        }
        props.rgba?.let { view.setBackgroundColor(Integer.rotateRight(it, 8)) }
        props.foreground?.let { (view as TextView).setTextColor(Integer.rotateRight(it, 8)) }
        if (view !is DomportEditText) props.text?.let { (view as TextView).text = it }
        props.font?.let { font ->
            val label = view as TextView
            font.locale?.let { tag ->
                val locale = CssFamilies.documentLocale(tag)
                // A matching primary locale can still carry secondary UI
                // fallbacks that the document shaper did not request.
                if (label.textLocales.size() != 1 || label.textLocale != locale) {
                    label.textLocales = android.os.LocaleList(locale)
                }
            }
            val base = font.face ?: DomportText.systemTypeface(font.family, font.locale)
            label.typeface = if (font.styled) DomportText.styled(base, font.weight, font.italic) else base
            if (android.os.Build.VERSION.SDK_INT >= 26 && font.styled) {
                label.setFontVariationSettings(DomportText.variations(font.weight, font.italic))
            }
            // Match the document shaper at fractional display densities.
            label.paint.isSubpixelText = true
            label.paint.hinting = android.graphics.Paint.HINTING_OFF
            label.setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, font.size)
        }
        props.image?.let { (view as ImageView).setImageBitmap(images[it]) }
        props.transform?.let { applyCssMatrix(view, it, resources.displayMetrics.density) }
        props.clipping?.let { axes ->
            params[id]?.clipping = axes
            applyCssClip(view, axes)
        }
    }
    /** Decode, validate topology and prepare native allocations before touching the tree. */
    fun applyBatch(bytes: ByteBuffer): HostEvent = applyBatch(Dpm1.decode(bytes), emptyMap())
    internal fun applyBatch(batch: Batch, images: Map<Long, Bitmap>): HostEvent {
        mainThread()
        check(!disposed)
        val current = checkNotNull(tree)
        require(batch.imageKeys().all(images::containsKey))
        val transaction = current.Transaction(batch, resources.displayMetrics.density)
        val fresh = mutableMapOf<Long, View>()
        for (op in batch.ops) if (op is Op.Create) {
            val view = newView(op)
            if (viewProvider != null) require(view !in views.values && view !in fresh.values)
            fresh[op.id] = view
        }
        scroll?.beforeMount()
        for (op in batch.ops) {
            val id = op.id
            when (op) {
                is Op.Create -> {
                    views[id] = fresh.getValue(id)
                    params[id] = FrameParams()
                    creationCount++
                    patch(id, op.props, images)
                }
                is Op.Update -> patch(id, op.props, images)
                is Op.Insert -> {
                    val view = views.getValue(id)
                    if (op.move) (view.parent as ViewGroup).removeView(view)
                    val parent = scroll?.container(op.parent) ?: views.getValue(op.parent) as ViewGroup
                    val p = params.getValue(id)
                    parent.addView(view, op.index, p)
                }
                is Op.Remove -> {
                    val view = views.getValue(id)
                    (view.parent as ViewGroup).removeView(view)
                }
                is Op.Destroy -> {
                    val view = views.remove(id)!!
                    view.cancelPendingInputEvents()
                    view.isPressed = false
                    view.setOnClickListener(null)
                    view.setOnTouchListener(null)
                    params.remove(id)
                }
            }
        }
        transaction.commit()
        scroll?.afterMount()
        val event = HostEvent(surfaceId, generation, revision, System.nanoTime())
        if (batch.base == 0L) onFirstMount?.invoke(event)
        onApplied?.invoke(event)
        return event
    }
    /** Called by a presentation observer, never by applyBatch. */
    fun contentPresented(event: HostEvent) {
        mainThread()
        if (!disposed && !presented && event.surfaceId == surfaceId && event.generation == generation &&
            event.revision in 1..revision && event.monotonicNs > 0) {
            presented = true
            onFirstContentPresented?.invoke(event)
        }
    }
    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        publishViewport(rootWindowInsets)
    }
    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        publishViewport(insets)
        return super.onApplyWindowInsets(insets)
    }
    @Suppress("DEPRECATION")
    private fun publishViewport(insets: WindowInsets?) {
        if (width <= 0 || height <= 0 || disposed) return
        val d = resources.displayMetrics.density
        val value = HostViewport(width / d, height / d, d,
            (insets?.systemWindowInsetLeft ?: 0) / d, (insets?.systemWindowInsetTop ?: 0) / d,
            (insets?.systemWindowInsetRight ?: 0) / d, (insets?.systemWindowInsetBottom ?: 0) / d)
        if (value != viewport) { viewport = value; runtime?.resize(value) }
    }
    private fun send(request: HostRequest) {
        mainThread()
        check(!disposed)
        val port = runtime ?: throw UnsupportedOperationException("domport.host.unsupported")
        port.enqueue(request)
    }
    override fun open(appId: String) = send(HostRequest.Open(appId))
    override fun loadURL(url: URI) = send(HostRequest.Navigate(url))
    override fun load(document: LocalDocument) = send(HostRequest.Load(document))
    override fun back() = send(HostRequest.Back)
    override fun forward() = send(HostRequest.Forward)
    override fun retry() = send(HostRequest.Retry)
    override fun cancel() = send(HostRequest.Cancel)
    override fun dispose() {
        mainThread()
        if (disposed) return
        disposed = true
        val evicted = parked
        parked = null
        clearViews()
        evicted?.viewports?.values?.forEach { it.discard() }
        runtime?.dispose()
        runtime = null
        extensions = null
        viewProvider = null
        onTap = null
        onScrollObservation = null
        scroll = null
        editors = null
        semantics = null
        onAccessibilityObservation = null
        onEditorObservation = null
        onApplied = null
        onFirstMount = null
        onFirstContentPresented = null
        onError = null
    }
}
