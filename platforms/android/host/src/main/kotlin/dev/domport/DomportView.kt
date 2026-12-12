package dev.domport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Rect
import android.os.Looper
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import java.net.URI
import java.nio.ByteBuffer

private class FrameParams(var css: CssFrame = CssFrame(0f, 0f, 0f, 0f)) : ViewGroup.LayoutParams(0, 0) {
    var clipping = 0
    var absoluteX = 0f
    var absoluteY = 0f
    var leftPx = 0
    var topPx = 0
    fun align(parent: FrameParams?, scale: Float) {
        val x = parent?.absoluteX ?: 0f
        val y = parent?.absoluteY ?: 0f
        absoluteX = x + css.x
        absoluteY = y + css.y
        val left = pixel(absoluteX, scale)
        val top = pixel(absoluteY, scale)
        leftPx = left - pixel(x, scale)
        topPx = top - pixel(y, scale)
        width = pixel(absoluteX + css.width, scale) - left
        height = pixel(absoluteY + css.height, scale) - top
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
    internal fun placeViewport(viewport: ScrollView, width: Float, height: Float) {
        val bounds = FrameParams(CssFrame(0f, 0f, width, height))
        if (viewport.parent == null) addView(viewport, bounds) else viewport.layoutParams = bounds
    }
    // An enabled descendant still participates when its parent is skipped.
    override fun onTouchEvent(event: MotionEvent): Boolean = allowsTouches && super.onTouchEvent(event)
    init { clipChildren = false; clipToPadding = false }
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
                if (x) scrollX else -CLIP_LIMIT, if (y) scrollY else -CLIP_LIMIT,
                if (x) scrollX + width else CLIP_LIMIT, if (y) scrollY + height else CLIP_LIMIT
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
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            val params = child.layoutParams as FrameParams
            val x = params.absoluteX
            val y = params.absoluteY
            val ownerParams = layoutParams as? FrameParams ?: (parent as? NativeViewport)?.layoutParams as? FrameParams
            params.align(ownerParams, scale)
            if (x != params.absoluteX || y != params.absoluteY) child.forceLayout()
            child.measure(MeasureSpec.makeMeasureSpec(params.width, MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec(params.height, MeasureSpec.EXACTLY))
        }
    }
    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        for (i in 0 until childCount) {
            val child = getChildAt(i)
            val p = child.layoutParams as FrameParams
            child.layout(p.leftPx, p.topPx, p.leftPx + p.width, p.topPx + p.height)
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
        parked = if (park == 0L) null else Parked(
            requireNotNull(tree), views.filterKeys { it != 1L }, params.toMap(),
            List(childCount) { getChildAt(it) }, creationCount,
            (background as? android.graphics.drawable.ColorDrawable)?.color ?: Color.TRANSPARENT,
        )
        clearViews()
        views[1] = this
        tree = nextTree
        if (incoming != null) {
            views.putAll(incoming.views)
            params.putAll(incoming.params)
            setBackgroundColor(incoming.color)
            incoming.roots.forEach { addView(it) }
        }
        for ((id, view) in views) installClick(view, id)
        creationCount = incoming?.created ?: 0
        presented = false
    }
    private fun clearViews() {
        semantics?.clear()
        editors?.clear()
        scroll?.clear()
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
            ViewKind.SCROLL -> ScrollView(context)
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
            if (view.parent is ScrollView) {
                view.layoutParams = view.layoutParams.apply { width = p.width; height = p.height }
            }
            view.requestLayout()
        }
        props.rgba?.let { view.setBackgroundColor(Integer.rotateRight(it, 8)) }
        props.foreground?.let { (view as TextView).setTextColor(Integer.rotateRight(it, 8)) }
        if (view !is DomportEditText) props.text?.let { (view as TextView).text = it }
        props.font?.let { font ->
            val label = view as TextView
            val base = font.face ?: DomportText.systemTypeface(font.family)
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
                    parent.addView(view, op.index, if (parent is ScrollView) android.widget.FrameLayout.LayoutParams(p.width, p.height) else p)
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
        parked = null
        clearViews()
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
