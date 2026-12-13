package dev.domport.performance

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.io.File
import kotlin.math.roundToInt

internal class PaintedBox(context: Context, item: JSONObject): View(context) {
    val foreground = css(item.optString("color","#00000000"))
    private val element = item.optString("tag")
    private val identifier = item.optString("id")
    fun represents(marker: JSONObject): Boolean = element.isNotEmpty() &&
        element == marker.optString("tag") && identifier == marker.optString("id")
    var fill = css(item.optString("background","#00000000"))
        set(value) {
            if (field != value) { field = value; invalidate() }
        }
    private val radius = item.optDouble("radius",0.0).toFloat()*resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val edges = List(4) { side ->
        val edge = item.optJSONArray("borders")?.optJSONObject(side)
        if (edge == null || edge.optString("style") in listOf("none","hidden")) null
        else edge.getDouble("width").toFloat()*resources.displayMetrics.density to css(edge.getString("color"))
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        paint.color = fill
        canvas.drawRoundRect(0f,0f,w,h,radius,radius,paint)
        edges.forEachIndexed { side, edge ->
            edge ?: return@forEachIndexed
            val (n, color) = edge
            if (n <= 0) return@forEachIndexed
            paint.color = color
            when (side) {
                0 -> canvas.drawRect(0f,0f,w,n,paint)
                1 -> canvas.drawRect(w-n,0f,w,h,paint)
                2 -> canvas.drawRect(0f,h-n,w,h,paint)
                3 -> canvas.drawRect(0f,0f,n,h,paint)
            }
        }
    }
}

/** Paint real native controls in flow order. No snapshots or browser content. */
internal class NativeScene(
    context: Context, private val directory: File, private val view: JSONObject,
    private val typography: Typography, private val geometryLoop: Boolean, private val action: () -> Unit,
) : FrameLayout(context) {
    private val scale = resources.displayMetrics.density
    private val control = view.getJSONObject("tap").getJSONArray("rect").rect()
    private var down = false
    private var active = false
    var scroll: ScrollView? = null
        private set
    var reads = 0
        private set
    private val mounted = mutableListOf<Pair<JSONObject,View>>()
    val painted: List<Pair<JSONObject,View>> get() = mounted

    private fun px(x: Float) = (x*scale).roundToInt()
    private fun params(r: RectF) = LayoutParams((px(r.right)-px(r.left)).coerceAtLeast(1),
        (px(r.bottom)-px(r.top)).coerceAtLeast(1), Gravity.LEFT or Gravity.TOP).also {
        it.leftMargin = px(r.left)
        it.topMargin = px(r.top)
    }

    private fun build(item: JSONObject): View {
        val result = when (item.getString("kind")) {
            "box" -> PaintedBox(context,item)
            "text" -> TextView(context).apply {
                setPadding(0,0,0,0)
                includeFontPadding = false
                setSingleLine()
                setHorizontallyScrolling(false)
                setTextSize(TypedValue.COMPLEX_UNIT_DIP,item.getDouble("fontSize").toFloat())
                setTextColor(css(item.getString("color")))
                textLocales = typography.locales(item)
                typeface = typography.typeface(item)
                setFontVariationSettings(typography.variations(item))
                paint.isSubpixelText = true
                paint.hinting = Paint.HINTING_OFF
                paint.isUnderlineText = item.optBoolean("underline")
                layoutDirection = if (item.optString("direction")=="rtl") LAYOUT_DIRECTION_RTL else LAYOUT_DIRECTION_LTR
                gravity = Gravity.CENTER_VERTICAL or when(item.optString("align")) {
                    "right","end" -> Gravity.END
                    "center" -> Gravity.CENTER_HORIZONTAL
                    else -> Gravity.START
                }
                text = item.getString("text")
            }
            "image" -> ImageView(context).apply {
                val key = item.getString("sha256")
                check(key.matches(Regex("[0-9a-f]{64}")))
                val bytes = File(directory,"blobs/$key").readBytes()
                require(digest(bytes) == key)
                scaleType = ImageView.ScaleType.FIT_XY
                setImageBitmap(checkNotNull(BitmapFactory.decodeByteArray(bytes,0,bytes.size)))
            }
            else -> error("Unknown scene item")
        }
        result.alpha = item.optDouble("opacity",1.0).toFloat()
        return result
    }

    fun showFrame(phase: String) {
        active = phase=="before"
        val frame = view.getJSONObject(phase)
        val items = frame.getJSONArray("items")
        if (phase=="after" && update(frame)) return
        mounted.clear()
        removeAllViews()
        val bg = css(frame.optString("background","#00000000"))
        setBackgroundColor(if (bg == Color.TRANSPARENT) Color.WHITE else bg)
        val config = view.optJSONObject("scroll")
        val bounds = config?.getJSONArray("rect")?.rect()
        scroll = null
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            val r = item.getJSONArray("rect").rect()
            // Include every scroll row, not just those in the initial clip.
            if (bounds != null && r.top >= bounds.top && r.width() <= bounds.width()+1) continue
            val child = build(item)
            if (geometryLoop && item.optString("id")=="card") {
                child.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
                    val bounds = android.graphics.Rect()
                    repeat(256) {
                        v.getHitRect(bounds)
                        check(v.width==v.layoutParams.width && bounds.width()==v.width)
                        reads+=2
                    }
                }
            }
            addView(child,params(r))
            mounted.add(item to child)
        }
        if (config != null && bounds != null) {
            val content = FrameLayout(context)
            val rows = config.getJSONArray("rows")
            for (i in 0 until rows.length()) {
                val item = rows.getJSONObject(i)
                content.addView(PaintedBox(context,item),params(item.getJSONArray("rect").rect()))
            }
            scroll = ScrollView(context).also {
                it.isFillViewport = true
                it.addView(content, LayoutParams(-1,px(config.getDouble("contentHeight").toFloat())))
                addView(it,params(bounds))
            }
        }
    }

    // The counter/width examples update existing Android views. A navigation
    // with a different tree takes the new-document path above.
    private fun update(frame: JSONObject): Boolean {
        val items = frame.getJSONArray("items")
        val changes = (0 until items.length()).map { items.getJSONObject(it) }.filter {
            val area = view.optJSONObject("scroll")?.getJSONArray("rect")?.rect()
            val r = it.getJSONArray("rect").rect()
            area == null || r.top<area.top || r.width()>area.width()+1
        }
        if (mounted.size!=changes.size) return false
        for (i in mounted.indices) {
            val prior = mounted[i].first
            val next = changes[i]
            if (listOf("kind","id","tag","sha256","radius","borders","fontFamily","fontSize",
                    "fontWeight","align","italic","direction","language","color").any { prior.optString(it)!=next.optString(it) })
                return false
        }
        for (i in mounted.indices) {
            val (prior, child) = mounted[i]
            val next = changes[i]
            mounted[i] = next to child
            if (prior.getJSONArray("rect").toString()!=next.getJSONArray("rect").toString())
                child.layoutParams = params(next.getJSONArray("rect").rect())
            if (child is PaintedBox) child.fill = css(next.optString("background","#00000000"))
            if (child is TextView && child.text.toString()!=next.getString("text")) child.text = next.getString("text")
            child.alpha = next.optDouble("opacity",1.0).toFloat()
        }
        return true
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        val inside = control.contains(event.x/scale,event.y/scale)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> down = active && inside
            MotionEvent.ACTION_CANCEL -> down = false
            MotionEvent.ACTION_UP -> {
                val click = down && active && inside
                down = false
                if (click) return performClick()
            }
        }
        return down
    }

    override fun performClick(): Boolean {
        if (!active) return false
        super.performClick()
        active = false
        action()
        showFrame("after")
        return true
    }
}
