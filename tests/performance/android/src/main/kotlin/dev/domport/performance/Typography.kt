package dev.domport.performance

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import android.graphics.text.TextRunShaper
import android.os.LocaleList
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.security.MessageDigest
import kotlin.math.abs

private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
internal fun digest(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
internal fun array(vararg fields: Number) = JSONArray(fields.toList())
internal fun JSONArray.rect() = RectF(getDouble(0).toFloat(), getDouble(1).toFloat(),
    (getDouble(0) + getDouble(2)).toFloat(), (getDouble(1) + getDouble(3)).toFloat())
internal fun RectF.values() = array(left, top, width(), height())
internal fun String.squash() = trim().replace(Regex("""\s+""")," ")
internal fun css(value: String): Int {
    require(value.matches(Regex("#[0-9a-fA-F]{8}")))
    return Integer.rotateRight(value.substring(1).toLong(16).toInt(), 8)
}
internal fun rgba(value: Int) = "#%08x".format(Integer.rotateLeft(value,8))
internal fun View.views(): Sequence<View> = sequence {
    if (visibility == View.VISIBLE && alpha > 0) {
        yield(this@views)
        if (this@views is ViewGroup) {
            for (i in 0 until childCount) yieldAll(getChildAt(i).views())
        }
    }
}

internal class Typography(private val directory: File, private val scale: Float) {
    private val faces = mutableMapOf<String, Typeface>()
    private val nativeDigests = mutableMapOf<Int, String>()
    private val compressed = mutableMapOf<String, String>()
    private val used = sortedSetOf<String>()
    private val glyphs = JSONArray()
    private val decoded = JSONArray()
    private val readings = mutableSetOf<String>()
    private val snapshots = mutableListOf<() -> Unit>()
    private var missingRaster = false
    private var rangeMismatch = false
    private val binding = FontBinding()

    fun prepare(view: JSONObject) {
        val list = view.optJSONArray("fonts") ?: return
        for (i in 0 until list.length()) {
            val item = list.getJSONObject(i)
            val name = item.getString("sha256")
            require(name.matches(Regex("[a-f0-9]{64}")))
            val data = File(directory,"blobs/$name").readBytes()
            require(digest(data) == name)
            val bytes = checkNotNull(Bench.decode(data))
            val id = digest(bytes)
            compressed[id] = name
            val family = if (item.isNull("family")) "" else item.getString("family")
            val font = Font.Builder(ByteBuffer.allocateDirect(bytes.size).apply { put(bytes); flip() }).build()
            val face = Typeface.CustomFallbackBuilder(FontFamily.Builder(font).build()).build()
            if (family.isNotEmpty()) faces[family.lowercase()] = face
            decoded.put(record("sourceSHA256" to name,"decodedSHA256" to id,"family" to family))
        }
    }

    private fun weight(item: JSONObject) = kotlin.math.round(item.optDouble("fontWeight",400.0)).toInt()
        .also { require(it in 1..1000) }

    fun variations(item: JSONObject): String =
        "'wght' " + weight(item) + ", 'ital' " + (if (item.optBoolean("italic")) 1 else 0)

    // A CSS generic can select the locale's Hangul face while system-ui
    // still uses Android's UI family. Derive the candidate from the OS shaper.
    // It must independently reproduce the browser mask and advance.
    private val regional = lazy<Pair<Typeface,Font?>> {
        val ordinary = Typeface.SANS_SERIF to null
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            typeface = Typeface.SANS_SERIF
            textLocales = LocaleList(java.util.Locale.KOREAN)
            textSize = 40f
        }
        val sample = TextRunShaper.shapeTextRun("한",0,1,0,1,0f,0f,false,paint)
        if (sample.glyphCount() != 1 || sample.getGlyphId(0) == 0) return@lazy ordinary
        val font = sample.getFont(0)
        if (font.localeList.get(0)?.language != "ko") return@lazy ordinary
        val primary = Typeface.CustomFallbackBuilder(FontFamily.Builder(font).build()).build()
        primary to font
    }

    fun locales(item: JSONObject) = LocaleList(FontStack.language(item.optString("language", "und")))

    private fun base(item: JSONObject): Typeface = FontStack.select(
        item.optString("fontFamily", "sans-serif"),faces,Typeface.SANS_SERIF,
        { if (FontStack.koreanSans(locales(item)[0])) regional.value.first else Typeface.SANS_SERIF },
        Typeface.SERIF,Typeface.MONOSPACE
    )

    fun typeface(item: JSONObject): Typeface {
        val base = base(item)
        return Typeface.create(base,weight(item),item.optBoolean("italic"))
    }

    // This is done outside the presentation interval. Hash the selected file
    // or mmap, not the family name. A font collection also needs the TTC index.
    private fun identify(font: Font) = nativeDigests.getOrPut(font.sourceIdentifier) {
        val hash = MessageDigest.getInstance("SHA-256")
        val file = font.file
        if (file != null && file.isFile && file.canRead()) file.inputStream().use { source ->
            val buffer = ByteArray(65536)
            while (true) {
                val n = source.read(buffer)
                if (n < 0) break
                hash.update(buffer,0,n)
            }
        } else hash.update(font.buffer.duplicate().apply { rewind() })
        hex(hash.digest())
    }

    private fun shape(text: String, paint: Paint, rtl: Boolean, source: String, observation: String = "") {
        if (text.isBlank()) return
        val face = paint.typeface ?: Typeface.DEFAULT
        val key = digest(listOf(text,face,face.weight,face.isItalic,paint.textSize,paint.textLocales.toLanguageTags(),rtl,observation,
            paint.fontVariationSettings,paint.isFakeBoldText,paint.textSkewX).joinToString("/").toByteArray())
        if (!readings.add(key)) return
        val runs = TextRunShaper.shapeTextRun(text,0,text.length,0,text.length,0f,0f,rtl,paint)
        val count = runs.glyphCount()
        if (count == 0) return
        val fonts = sortedSetOf<String>()
        val instances = linkedMapOf<String,JSONObject>()
        val data = ByteBuffer.allocate(16*count)
        for (i in 0 until count) {
            val font = runs.getFont(i)
            val sha = identify(font)
            if (source=="webview-css-and-os-shape") binding.register(sha,font,compressed.containsKey(sha))
            val file = compressed[sha] ?: sha
            used.add(file)
            fonts.add(file)
            // One file may supply many weights, and collections may also
            // contain different static faces. Record the actual glyph font
            // separately from the requested paint and its synthetic style.
            val axes = font.axes.orEmpty().sortedBy { it.tag }
            val style = font.style
            val instance = listOf(file,font.ttcIndex,style.weight,style.slant,
                axes.joinToString { it.tag + "=" + it.styleValue }).joinToString("/")
            instances.getOrPut(instance) {
                record("sourceSHA256" to file,"decodedSHA256" to sha,"ttcIndex" to font.ttcIndex,
                    "weight" to style.weight,"slant" to style.slant,
                    "axes" to JSONArray(axes.map { record("tag" to it.tag,"value" to it.styleValue) }))
            }
            data.putInt(font.ttcIndex).putInt(runs.getGlyphId(i)).putFloat(runs.getGlyphX(i)).putFloat(runs.getGlyphY(i))
        }
        glyphs.put(record("source" to source,"count" to count,"advance" to runs.advance/scale,
            "fontSize" to paint.textSize/scale,"paintLanguage" to paint.textLocales.toLanguageTags(),
            "instances" to JSONArray(instances.values),"weight" to face.weight,"italic" to face.isItalic,
            "variationSettings" to (paint.fontVariationSettings ?: ""),
            "fakeBold" to paint.isFakeBoldText,"skewX" to paint.textSkewX,
            "fonts" to JSONArray(fonts),"glyphSHA256" to digest(data.array()),"textSHA256" to digest(text.toByteArray())))
    }

    fun native(root: View) {
        root.views().filterIsInstance<TextView>().forEach {
            if (it.isShown && it.getGlobalVisibleRect(android.graphics.Rect())) {
                val paint = Paint(it.paint)
                val text = it.text.toString()
                val rtl = it.layoutDirection == View.LAYOUT_DIRECTION_RTL
                snapshots.add { shape(text,paint,rtl,"android-text-paint") }
            }
        }
    }

    fun browser(result: JSONObject?) {
        if (result == null || result.getBoolean("incomplete")) missingRaster = true
        if (result != null) snapshots.add { browserGlyphs(result.getJSONArray("out")) }
    }

    private fun alpha(bitmap: Bitmap): ByteArray {
        val pixels = IntArray(bitmap.width*bitmap.height)
        bitmap.getPixels(pixels,0,bitmap.width,0,0,bitmap.width,bitmap.height)
        return ByteArray(pixels.size) { (pixels[it] ushr 24).toByte() }
    }

    // WebView does not expose renderer Font objects. Compare its actual
    // detached-canvas mask at the device's physical size with independently rasterized paints.
    // Hash the backing files of every candidate, including system fallbacks.
    private fun attribution(item: JSONObject, expected: JSONArray): JSONObject {
        val w = item.getInt("w")
        val h = item.getInt("h")
        val baseline = item.getInt("y")
        require(w in 1..4096 && h in 1..512 && baseline in 1 until h)
        val png = Base64.decode(item.getString("mask"),Base64.DEFAULT)
        val browser = checkNotNull(BitmapFactory.decodeByteArray(png,0,png.size))
        require(browser.width == w && browser.height == h)
        val mask = alpha(browser)
        browser.recycle()
        val ink = mask.any { it.toInt()!=0 }
        val text = item.getString("text")
        val rtl = item.getString("direction")=="rtl"
        val available = item.getBoolean("faceAvailable")
        val advance = item.getDouble("rasterAdvance")
        val candidates = JSONArray()
        val matches = mutableSetOf<List<String>>()
        val faces = listOf(typeface(item)) + listOf(Typeface.SANS_SERIF,Typeface.SERIF,Typeface.MONOSPACE)
            .map { Typeface.create(it,weight(item),item.optBoolean("italic")) }
        val bitmap = Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val size = item.getDouble("rasterSize").toFloat()
        for (face in faces.distinct()) for (variation in listOf(false,true)) {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
                textLocales = locales(item)
                typeface = face
                textSize = size
            }
            if (variation && !paint.setFontVariationSettings(variations(item))) continue
            for (mode in listOf(Paint.HINTING_ON,Paint.HINTING_OFF)) for (linear in listOf(false,true)) {
                paint.hinting = mode
                paint.isLinearText = linear
                val run = TextRunShaper.shapeTextRun(text,0,text.length,0,text.length,0f,0f,rtl,paint)
                val files = (0 until run.glyphCount()).map {
                    val id = identify(run.getFont(it))
                    compressed[id] ?: id
                }.distinct().sorted()
                bitmap.eraseColor(Color.TRANSPARENT)
                canvas.drawTextRun(text,0,text.length,0,text.length,2f,baseline.toFloat(),rtl,paint)
                val pixels = alpha(bitmap)
                if (available && ink && files.isNotEmpty() && abs(run.advance-advance)<=1.0/64 &&
                    pixels.contentEquals(mask)) matches.add(files)
                candidates.put(record("files" to JSONArray(files),"advance" to run.advance,
                    "hinting" to mode,"linear" to linear,"variation" to variation,"pixelSHA256" to digest(pixels)))
            }
        }
        bitmap.recycle()
        val matched = matches.singleOrNull() == (0 until expected.length()).map { expected.getString(it) }
        return record("width" to w,"height" to h,"baseline" to baseline,"size" to item.getDouble("rasterSize"),
            "scale" to item.getDouble("rasterScale"),"advance" to advance,
            "ink" to ink,"pixelSHA256" to digest(mask),"candidates" to candidates,"matched" to matched)
    }

    private fun browserGlyphs(runs: JSONArray) {
        for (i in 0 until runs.length()) {
            val item = runs.getJSONObject(i)
            require(item.getDouble("rasterScale")==scale.toDouble())
            require(abs(item.getDouble("rasterSize")-item.getDouble("fontSize")*scale)<=0.0001)
            require(item.getDouble("advance")==item.getDouble("rasterAdvance")/scale)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
                textLocales = locales(item)
                typeface = this@Typography.typeface(item)
                setFontVariationSettings(variations(item))
                textSize = item.getDouble("rasterSize").toFloat()
            }
            val length = glyphs.length()
            shape(item.getString("text"),paint,item.getString("direction")=="rtl","webview-css-and-os-shape",
                digest(item.toString().toByteArray()))
            if (glyphs.length() != length) {
                val run = glyphs.getJSONObject(length)
                val dom = item.getJSONObject("dom")
                val string = dom.getString("text")
                dom.remove("text")
                dom.put("textSHA256",digest(string.toByteArray()))
                val lang = dom.getString("language")
                val advance = item.getDouble("advance")
                val comparable = dom.isNull("exclusion")
                if (lang!=item.getString("measureLanguage") || lang!=item.getString("canvasLanguage") ||
                    lang!=run.getString("paintLanguage") || dom.getString("direction")!=item.getString("direction") ||
                    comparable && (dom.getString("textSHA256")!=run.getString("textSHA256") ||
                        dom.getInt("fragments")!=1 || abs(dom.getDouble("width")-advance)>1.0/64)) rangeMismatch = true
                run.put("dom",dom)
                    .put("measureLanguage",item.getString("measureLanguage"))
                    .put("canvasLanguage",item.getString("canvasLanguage"))
                    .put("direction",item.getString("direction")).put("kerning",item.getString("kerning"))
                    .put("browserAdvance",advance)
                    .put("cssWeight",weight(item)).put("cssItalic",item.optBoolean("italic"))
                    .put("faceAvailable",item.getBoolean("faceAvailable"))
                    .put("raster",attribution(item,run.getJSONArray("fonts")))
                // Glyph order and font priority can differ: the first
                // character can use a fallback before a space or Hangul.
                val primary = if (regional.isInitialized() && base(item) == regional.value.first)
                    regional.value.second else null
                if (primary != null) {
                    val all = run.getJSONArray("instances")
                    val priority = identify(primary)
                    val byCSS = (0 until all.length()).map { all.getJSONObject(it) }.sortedByDescending {
                        it.getString("decodedSHA256")==priority && it.getInt("ttcIndex")==primary.ttcIndex
                    }
                    run.put("instances",JSONArray(byCSS))
                }
                binding.include(item,run)
            }
        }
    }

    fun report(environment: JSONObject, unavailable: JSONArray) {
        // The display clock and settled memory interval have ended. Do not
        // charge the text scene for reading and hashing system font files.
        snapshots.forEach { it() }
        snapshots.clear()
        if (missingRaster) unavailable.put("Incomplete WebView glyph raster capture")
        if (rangeMismatch) unavailable.put("WebView text observation differs from the document range")
        environment.put("faces", decoded).put("glyphs", glyphs).put("fonts", JSONArray(used))
    }

    fun confirm(activity: android.app.Activity, unavailable: JSONArray, done: () -> Unit) {
        binding.run(activity) { ok ->
            if (!ok) unavailable.put("WebView glyph raster could not be bound to one native font file set")
            done()
        }
    }
}
