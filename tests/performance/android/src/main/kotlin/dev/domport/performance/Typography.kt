package dev.domport.performance

import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import android.graphics.text.TextRunShaper
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.security.MessageDigest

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

    fun typeface(item: JSONObject): Typeface {
        val families = item.optString("fontFamily", "sans-serif").split(',').map { it.trim(' ', '"', '\'').lowercase() }
        val base = families.firstNotNullOfOrNull { faces[it] } ?: when {
            families.any { it in listOf("monospace", "courier", "courier new") } -> Typeface.MONOSPACE
            families.any { it in listOf("times", "times new roman", "serif") } -> Typeface.SERIF
            else -> Typeface.SANS_SERIF
        }
        return Typeface.create(base,item.optInt("fontWeight",400).coerceIn(1,1000),item.optBoolean("italic"))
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

    private fun shape(text: String, paint: Paint, rtl: Boolean, source: String) {
        if (text.isBlank()) return
        val key = digest(("$text/" + paint.typeface + "/" + paint.textSize + "/" + rtl).toByteArray())
        if (!readings.add(key)) return
        val runs = TextRunShaper.shapeTextRun(text,0,text.length,0,text.length,0f,0f,rtl,paint)
        val count = runs.glyphCount()
        if (count == 0) return
        val fonts = sortedSetOf<String>()
        val data = ByteBuffer.allocate(16*count)
        for (i in 0 until count) {
            val font = runs.getFont(i)
            val sha = identify(font)
            used.add(compressed[sha] ?: sha)
            fonts.add(compressed[sha] ?: sha)
            data.putInt(font.ttcIndex).putInt(runs.getGlyphId(i)).putFloat(runs.getGlyphX(i)).putFloat(runs.getGlyphY(i))
        }
        glyphs.put(record("source" to source,"count" to count,"advance" to runs.advance/scale,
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

    // WebView keeps the renderer's Font objects private. Preserve this
    // distinction in every run and compare its actual canvas metrics against
    // the matched OS shaping result instead of claiming direct glyph access.
    fun browser(runs: JSONArray) {
        snapshots.add { browserGlyphs(runs) }
    }

    private fun browserGlyphs(runs: JSONArray) {
        for (i in 0 until runs.length()) {
            val item = runs.getJSONObject(i)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
                typeface = this@Typography.typeface(item)
                textSize = item.getDouble("fontSize").toFloat()*scale
            }
            val length = glyphs.length()
            shape(item.getString("text"),paint,item.getString("direction")=="rtl","webview-css-and-os-shape")
            if (glyphs.length() != length) {
                glyphs.getJSONObject(length).put("browserAdvance",item.getDouble("advance"))
                    .put("faceAvailable",item.getBoolean("faceAvailable"))
            }
        }
    }

    fun report(environment: JSONObject) {
        // The display clock and settled memory interval have ended. Do not
        // charge the text scene for reading and hashing system font files.
        snapshots.forEach { it() }
        snapshots.clear()
        environment.put("faces", decoded).put("glyphs", glyphs).put("fonts", JSONArray(used))
    }
}
