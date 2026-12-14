package dev.domport

import java.nio.BufferUnderflowException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.CharacterCodingException
import kotlin.math.ceil
import kotlin.math.floor

enum class ViewKind { BOX, TEXT, IMAGE, EDITOR, BUTTON, SCROLL }
data class CssFrame(val x: Float, val y: Float, val width: Float, val height: Float) {
    init {
        require(x.isFinite() && y.isFinite() && width.isFinite() && height.isFinite())
        require(width >= 0 && height >= 0)
    }
}

internal fun pixel(edge: Float, scale: Float): Int {
    val scaled = edge.toDouble() * scale
    require(scaled.isFinite() && scaled in -1_000_000_000.0..1_000_000_000.0)
    return (if (scaled >= 0) floor(scaled + 0.5) else ceil(scaled - 0.5)).toInt()
}
internal data class Props(val frame: CssFrame?, val rgba: Int?, val text: String?,
    val image: Long? = null, val transform: List<Float>? = null, val font: ViewFont? = null,
    val clipping: Int? = null, val foreground: Int? = null)
internal data class ViewFont(val revision: Long, val size: Float, val family: String,
    val face: android.graphics.Typeface?, val weight: Int = 400, val italic: Boolean = false,
    val styled: Boolean = false, val locale: String? = null)
internal sealed class Op(val id: Long) {
    class Create(id: Long, val kind: ViewKind, val props: Props) : Op(id)
    class Insert(id: Long, val parent: Long, val index: Int, val move: Boolean) : Op(id)
    class Update(id: Long, val props: Props) : Op(id)
    class Remove(id: Long) : Op(id)
    class Destroy(id: Long) : Op(id)
}
internal data class Batch(val surface: Long, val generation: Long, val base: Long,
    val revision: Long, val ops: List<Op>)

/** Reads a bounded slice without mutating the caller's position or byte order. */
internal object Dpm1 {
    fun decode(source: ByteBuffer, layout: Boolean = false, fonts: Boolean = false,
               clipping: Boolean = false, foreground: Boolean = false, typography: Boolean = false,
               language: Boolean = false): Batch {
        val b = source.slice().order(ByteOrder.LITTLE_ENDIAN)
        try {
            val styled = when (b.int) {
                0x314d5044 -> { require(!typography && !language); false }
                0x324d5044 -> { require(!language); require(typography && fonts); true }
                0x334d5044 -> { require(language && typography && fonts); true }
                else -> errorFormat("magic")
            }
            val count = b.int
            val surface = b.id()
            val generation = b.id()
            val base = b.long
            val revision = b.id()
            require(base >= 0 && revision > base)
            require(count in 1..minOf(1_000_000, b.remaining() / 9))
            val ops = List(count) {
                val tag = b.byte()
                val id = b.id()
                when (tag) {
                    1 -> {
                        val kind = ViewKind.entries.getOrNull(b.byte() - 1) ?: errorFormat("view kind")
                        val props = b.props(layout, fonts, clipping, foreground, styled, language)
                        if (props.clipping != null) require(kind == ViewKind.BOX)
                        if (props.image != null) require(props.image > 0 && kind == ViewKind.IMAGE)
                        if (props.font != null || props.foreground != null)
                            require(kind in listOf(ViewKind.TEXT, ViewKind.BUTTON, ViewKind.EDITOR))
                        Op.Create(id, kind, props)
                    }
                    2, 4 -> Op.Insert(id, b.id(), b.int.also { require(it >= 0) }, tag == 4)
                    3 -> Op.Update(id, b.props(layout, fonts, clipping, foreground, styled, language))
                    5 -> Op.Remove(id)
                    6 -> Op.Destroy(id)
                    else -> errorFormat("operation tag")
                }
            }
            require(!b.hasRemaining()) { "DPM1 trailing data" }
            return Batch(surface, generation, base, revision, ops)
        } catch (e: BufferUnderflowException) {
            throw IllegalArgumentException("DPM1 truncated", e)
        } catch (e: CharacterCodingException) {
            throw IllegalArgumentException("DPM1 invalid UTF-8", e)
        }
    }
    private fun errorFormat(field: String): Nothing = throw IllegalArgumentException("DPM1 $field")
    private fun ByteBuffer.byte() = get().toInt() and 255
    private fun ByteBuffer.id() = long.also { require(it > 0) }
    private fun ByteBuffer.languageTag(): String {
        val size = byte()
        require(size <= remaining())
        if (size == 0) return ""
        val tag = ByteArray(size).also { get(it) }.toString(Charsets.US_ASCII)
        tag.split('-').forEachIndexed { index, part ->
            require(part.length in 1..8 && part.all {
                it in 'a'..'z' || it in 'A'..'Z' || index > 0 && it in '0'..'9'
            })
        }
        return tag
    }
    private fun ByteBuffer.props(layout: Boolean, fonts: Boolean, clipping: Boolean,
                                 foreground: Boolean, styled: Boolean, language: Boolean): Props {
        val mask = byte()
        val allowed = (if (layout) 31 else 7) or (if (fonts) 32 else 0) or
            (if (layout && clipping) 64 else 0) or (if (foreground) 128 else 0)
        require(mask and allowed == mask)
        val frame = if (mask and 1 != 0) CssFrame(float, float, float, float) else null
        val rgba = if (mask and 2 != 0) int else null
        val text = if (mask and 4 != 0) {
            val size = int
            require(size >= 0 && size <= remaining())
            val data = slice().apply { limit(size) }
            position(position() + size)
            Charsets.UTF_8.newDecoder().decode(data).toString()
        } else null
        val key = if (mask and 8 != 0) long.also { require(it >= 0) } else null
        val affine = if (mask and 16 != 0) List(6) { float.also { require(it.isFinite()) } } else null
        val font = if (mask and 32 != 0) {
            val revision = long
            val scope = (revision ushr 32).toInt()
            val size = float
            val length = int
            require((scope != 0 || styled && revision == 0L) && size in 0f..16384f && length in 1..4096 && length <= remaining())
            val data = slice().apply { limit(length) }
            position(position() + length)
            val family = Charsets.UTF_8.newDecoder().decode(data).toString()
            require('\u0000' !in family)
            val weight = if (styled) short.toInt().also { require(it in 1..1000) } else 400
            val italic = styled && byte().also { require(it <= 1) } == 1
            val locale = if (language) languageTag() else null
            // Retain the face before a navigation retires the registry.
            val face = if (revision.toInt() != 0)
                requireNotNull(DomportText.registeredTypeface(family, scope, locale)) else null
            ViewFont(revision, size, family, face, weight, italic, styled, locale)
        } else null
        val axes = if (mask and 64 != 0) byte().also { require(it <= 3) } else null
        val color = if (mask and 128 != 0) int else null
        return Props(frame, rgba, text, key, affine, font, axes, color)
    }
}
