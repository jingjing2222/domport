package dev.domport.performance

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.FrameMetrics
import android.view.PixelCopy
import android.view.View
import android.view.Window
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import kotlin.math.abs
import kotlin.math.roundToInt

/** The upper bound is the PixelCopy callback clock, never a host callback. */
internal class Display(private val activity: Activity, private val root: View, private val web:Boolean) : Choreographer.FrameCallback {
    var runtime:dev.domport.NativeRuntime?=null
    private val reader=SceneScope()
    val lastReading:JSONObject get()=reader.last

    private fun sample(document:View, target:JSONObject, tap:Boolean, done:(JSONObject?)->Unit) {
        if (web && document !is android.webkit.WebView) reader.read(document,root,runtime,target,tap,done)
        else inspect(document,root,target,done)
    }
    private val scheduler = Choreographer.getInstance()
    private val handler = Handler(Looper.getMainLooper())
    private val density = root.resources.displayMetrics.density
    private var live = true
    private var measuring = false
    private var begun = 0L
    private val reading = PageRead()
    private var copying = false
    var retiredReads = 0
        private set

    fun navigation() {
        if (reading.pending()) retiredReads++
        reading.navigate()
    }
    private var last = 0L
    private var attempts = 0
    private var lower = 0L
    private var pending: (() -> Unit)? = null
    private var previous: Bitmap? = null
    private var previousBounds: Rect? = null
    // Establish the observation buffer before idle PSS. Neither a lazy first
    // write nor a retained primer image should be charged to the document.
    private val pixels = Bitmap.createBitmap(root.width,root.height,Bitmap.Config.ARGB_8888).apply {
        eraseColor(Color.WHITE)
    }
    private val times = CallbackTimes()
    private var requestedHz = 0
    private var requestedMode = 0
    val periods = JSONArray()
    val expectedPeriods = JSONArray()
    var jank = 0
        private set
    var frames = 0
        private set
    var frame: ((Long) -> Unit)? = null
    private var dragSample: Bitmap? = null
    private var readingDrag = false
    val motion = JSONArray()
    val windowFrames = JSONArray()
    private val metric = Window.OnFrameMetricsAvailableListener { _, data, missed ->
        val ts = data.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP)
        if (measuring && ts >= begun) {
            windowFrames.put(record("vsyncNs" to ts.toString(), "dropped" to missed,
                "adjustedNs" to data.getMetric(FrameMetrics.VSYNC_TIMESTAMP).toString(),
                "durationNs" to data.getMetric(FrameMetrics.TOTAL_DURATION).toString(),
                "layoutNs" to data.getMetric(FrameMetrics.LAYOUT_MEASURE_DURATION).toString(),
                "drawNs" to data.getMetric(FrameMetrics.DRAW_DURATION).toString(),
                "swapNs" to data.getMetric(FrameMetrics.SWAP_BUFFERS_DURATION).toString()))
        }
    }

    fun start(hz: Int) {
        // Keep the refresh request local to this activity, as in the startup
        // benchmark. A touch must not silently switch only the input interval
        // to the faster mode. The verifier still consumes actual frame clocks.
        val display = checkNotNull(root.display)
        val current = display.mode
        val supported = display.supportedModes.map { mode ->
            DisplayModes.Mode(mode.modeId, mode.physicalWidth, mode.physicalHeight, mode.refreshRate)
        }.toTypedArray()
        val selected = DisplayModes.preferred(current.physicalWidth, current.physicalHeight, hz, supported)
        requestedHz = hz
        requestedMode = selected
        activity.window.attributes = activity.window.attributes.apply {
            preferredDisplayModeId = selected
            preferredRefreshRate = hz.toFloat()
        }
        if (android.os.Build.VERSION.SDK_INT >= 35) {
            activity.window.setFrameRatePowerSavingsBalanced(false)
            activity.window.setFrameRateBoostOnTouchEnabled(false)
            root.setRequestedFrameRate(hz.toFloat())
        }
        activity.window.addOnFrameMetricsAvailableListener(metric,handler)
        scheduler.postFrameCallback(this)
    }
    // Encode after the settled memory sample. Neither the reported mode
    // nor callback dispatch delay replaces a measured vsync interval.
    fun cadence(): JSONObject {
        val frames = JSONArray()
        val arrivals = JSONArray()
        val modes = JSONArray()
        val rates = JSONArray()
        for (index in 0 until times.size()) {
            frames.put(times.frame(index).toString())
            arrivals.put(times.arrival(index).toString())
            modes.put(times.modeId(index))
            rates.put(times.modeMilliHz(index))
        }
        return record("hz" to requestedHz, "requestedMode" to requestedMode,
            "frames" to frames, "arrivals" to arrivals, "modes" to modes, "modeMilliHz" to rates)
    }

    fun begin() { last = 0; begun = now(); measuring = true }
    fun stop() { measuring = false }
    fun beginScroll(bounds: RectF) {
        val region = checkNotNull(crop(bounds))
        val origin = IntArray(2)
        root.getLocationInWindow(origin)
        val x = origin[0]+region.centerX()
        val capture = Rect(x-1,origin[1]+region.top,x+1,origin[1]+region.bottom)
        val strip = Bitmap.createBitmap(2,capture.height(),Bitmap.Config.ARGB_8888)
        dragSample = strip
        frame = {
            if (!readingDrag && activity.hasWindowFocus()) {
                readingDrag = true
                val start = now()
                PixelCopy.request(activity.window,capture,strip,{ status ->
                    val time = now()
                    readingDrag = false
                    if (dragSample !== strip) strip.recycle()
                    else if (status==PixelCopy.SUCCESS) {
                        val pixels = bytes(strip,Rect(0,0,strip.width,strip.height))
                        motion.put(record("time" to time.toString(),"sampleStartNs" to start.toString(),
                            "pixelSHA256" to digest(pixels)))
                    }
                },handler)
            }
        }
    }

    fun endScroll() {
        frame = null
        if (!readingDrag) dragSample?.recycle()
        dragSample = null
    }
    fun close() {
        live = false
        runtime = null
        pending = null
        endScroll()
        activity.window.removeOnFrameMetricsAvailableListener(metric)
        scheduler.removeFrameCallback(this)
        reading.navigate()
        if (!copying) pixels.recycle()
        previous?.recycle()
        previous = null
    }

    override fun doFrame(frameTimeNanos: Long) {
        if (!live) return
        if (measuring) {
            val arrival = now()
            val display = checkNotNull(root.display)
            val mode = display.mode
            times.add(frameTimeNanos, arrival, mode.modeId, (mode.refreshRate * 1000f).roundToInt())
            if (last > 0) {
                val period = frameTimeNanos - last
                val expected = (1e9 / display.refreshRate).roundToInt()
                periods.put(period.toString())
                expectedPeriods.put(expected.toString())
                if (period > expected*1.5) jank++
                if (period>0L) frames++
            }
        }
        last = frameTimeNanos
        frame?.invoke(frameTimeNanos)
        if (!reading.pending() && !copying && activity.hasWindowFocus() && root.display?.displayId==0) pending?.invoke()
        if (live) scheduler.postFrameCallback(this)
    }

    private fun crop(bounds: RectF): Rect? {
        val r = Rect((bounds.left*density).roundToInt(), (bounds.top*density).roundToInt(),
            (bounds.right*density).roundToInt(), (bounds.bottom*density).roundToInt())
        return r.takeIf { it.intersect(0,0,root.width,root.height) && it.width() > 0 && it.height() > 0 }
    }

    private fun bytes(bitmap: Bitmap,r: Rect): ByteArray {
        val data = IntArray(r.width()*r.height())
        bitmap.getPixels(data,0,r.width(),r.left,r.top,r.width(),r.height())
        val buffer = ByteBuffer.allocate(data.size*4)
        buffer.asIntBuffer().put(data)
        return buffer.array()
    }

    private fun observeLabels(document:View,scope:JSONObject):Boolean {
        val element=scope.getJSONObject("element")
        if(document is dev.domport.DomportView && (element.getLong("generation")!=document.generation ||
            element.getLong("revision")!=document.revision))return false
        val labels=scope.getJSONArray("labels")
        for(i in 0 until labels.length()){
            val item=labels.getJSONObject(i)
            reader.last.put("fault","pixels").put("view",item.getString("view"))
            val clip=crop(item.getJSONArray("rect").rect())?:return false
            val data=bytes(pixels,clip)
            val source=ByteBuffer.wrap(data).asIntBuffer()
            val expected=css(item.getString("color"))
            var ink=0
            while(source.hasRemaining()){
                val c=source.get()
                if(abs(Color.red(c)-Color.red(expected))<=28 && abs(Color.green(c)-Color.green(expected))<=28
                    && abs(Color.blue(c)-Color.blue(expected))<=28)ink++
            }
            if(ink==0 || ink==source.capacity())return false
            item.put("pixelSHA256",digest(data)).put("ink",ink).put("area",source.capacity())
        }
        return true
    }

    // Measure both edges from the window itself. A width-only mutation
    // leaves the centre unchanged, so a centre pixel is insufficient.
    private fun solid(r: Rect, expected: Int): Rect? {
        fun matches(x: Int,y: Int): Boolean {
            val v = pixels.getPixel(x,y)
            return abs(Color.red(v)-Color.red(expected))<=4 &&
                abs(Color.green(v)-Color.green(expected))<=4 &&
                abs(Color.blue(v)-Color.blue(expected))<=4
        }
        val x = r.centerX()
        val y = r.centerY()
        if (!matches(x,y)) return null
        var l = x
        var t = y
        var right = x+1
        var bottom = y+1
        while (l>0 && matches(l-1,y)) l--
        while (t>0 && matches(x,t-1)) t--
        while (right<pixels.width && matches(right,y)) right++
        while (bottom<pixels.height && matches(x,bottom)) bottom++
        return Rect(l,t,right,bottom)
    }

    // Keep an independently read window image until the actual response
    // bounds are known. The button, body and response may all occupy
    // different regions. Always compare identical physical coordinates.
    fun waitFor(document: View, target: JSONObject, since: Long, phase: String,
                inventory: SceneInventory? = null, callback: (JSONObject) -> Unit) {
        check(pending==null)
        lower = since
        attempts = 0
        pending = {
            val ticket = reading.begin()
            sample(document,target,phase=="control"||phase=="primer") read@{ observed ->
                if (!reading.accept(ticket)) return@read
                if (!live || observed == null || ((phase=="control" || phase=="primer") && (!observed.getBoolean("enabled")
                        || !observed.optBoolean("fontsReady",true)))) {
                    return@read
                }
                if (inventory != null && !inventory.matches(observed.getJSONObject("scope"))) {
                    reader.last.put("fault", "incomplete child text or list markers")
                    return@read
                }
                val expected = target.getString("text").filterNot(Char::isWhitespace)
                val actual = observed.getString("text").filterNot(Char::isWhitespace)
                val region = crop(observed.getJSONArray("rect").rect())
                if (actual != expected || region == null) {
                    reader.last.put("fault","text").put("length",actual.length).put("digest",digest(actual.toByteArray()))
                    return@read
                }
                val pos = IntArray(2)
                root.getLocationInWindow(pos)
                val window = Rect(pos[0],pos[1],pos[0]+root.width,pos[1]+root.height)
                val start = now()
                attempts++
                copying = true
                PixelCopy.request(activity.window,window,pixels,{ result ->
                    val end = now()
                    copying = false
                    if (!live) {
                        pixels.recycle()
                        return@request
                    }
                    if (!reading.current(ticket) || result != PixelCopy.SUCCESS || !activity.hasWindowFocus()) return@request
                    val scope=observed.optJSONObject("scope")
                    if(scope!=null && !observeLabels(document,scope))return@request
                    val rgb = css(observed.getString(if (actual.isEmpty()) "background" else "color"))
                    val area = bytes(pixels,region)
                    val data = ByteBuffer.wrap(area).asIntBuffer()
                    var visible = 0
                    var different = 0
                    val origin = data.get(0)
                    val alpha = Color.alpha(rgb)
                    fun blend(foreground: Int, background: Int) =
                        (alpha*foreground+(255-alpha)*background+127)/255
                    val red = blend(Color.red(rgb),Color.red(origin))
                    val green = blend(Color.green(rgb),Color.green(origin))
                    val blue = blend(Color.blue(rgb),Color.blue(origin))
                    while(data.hasRemaining()) {
                        val color = data.get()
                        if (color != origin) different++
                        if (abs(Color.red(color)-red)<=28 && abs(Color.green(color)-green)<=28 &&
                            abs(Color.blue(color)-blue)<=28) visible++
                    }
                    if (alpha==0 || visible==0 || actual.isNotEmpty() && different==0 ||
                        actual.isEmpty() && (observed.getString("background")!=target.getString("background") ||
                            visible<region.width()*region.height()*.95)) {
                        lower = start
                        return@request
                    }
                    if (actual.isEmpty()) {
                        val painted = solid(region,rgb)
                        if (painted == null || abs(painted.width()-region.width())>1 ||
                            abs(painted.height()-region.height())>1) {
                            lower = start
                            return@request
                        }
                        observed.put("pixelBounds",array(painted.left,painted.top,painted.width(),painted.height()))
                    }
                    if (phase=="control" || phase=="response") {
                        val images = observed.getJSONArray("images")
                        val proofs = JSONArray()
                        for (i in 0 until images.length()) {
                            val clip = crop(images.getJSONArray(i).rect()) ?: continue
                            proofs.put(record("rect" to images.getJSONArray(i),"pixelSHA256" to digest(bytes(pixels,clip))))
                        }
                        observed.put("imagePixels",proofs)
                    }
                    // A solid panel can shrink without changing its colour.
                    // A crop of just the smaller panel misses the changed edge.
                    val comparison = Rect(region)
                    if (phase=="response" && actual.isEmpty()) previousBounds?.let { comparison.union(it) }
                    val hash = digest(if (comparison == region) area else bytes(pixels,comparison))
                    val before = previous?.let { digest(bytes(it,comparison)) }
                    if (phase=="response" && hash==before) {
                        lower = start
                        return@request
                    }
                    if (phase=="control") {
                        previous?.recycle()
                        previous = pixels.copy(Bitmap.Config.ARGB_8888,false)
                        previousBounds = Rect(region)
                    }
                    if (phase=="response") {
                        previous?.recycle()
                        previous = null
                        observed.put("baselineSHA256",checkNotNull(before))
                    }
                    pending = null
                    observed.put("ink",visible).put("samples",attempts).put("pixelSHA256",hash)
                        .put("earliestNs",lower.toString()).put("sampleStartNs",start.toString())
                        .put("latestNs",end.toString())
                        .put("sampleRect",array(comparison.left,comparison.top,comparison.width(),comparison.height()))
                    callback(observed)
                },handler)
            }
        }
    }
}
