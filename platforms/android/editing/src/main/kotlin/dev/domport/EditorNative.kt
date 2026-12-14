package dev.domport

import java.nio.ByteBuffer
import java.nio.ByteOrder

internal object EditorNative {
    @JvmStatic external fun edit(handle: Long, surface: Long, generation: Long, revision: Long,
        view: Long, time: Long, sequence: Long, basedOn: Long, intent: Int, start: Int, end: Int,
        backward: Boolean, markedStart: Int, markedEnd: Int, value: ByteArray): Int
    @JvmStatic external fun plan(handle: Long, generation: Long, status: IntArray): ByteArray?
}

internal enum class EditIntent(val code: Int) {
    FOCUS(1), BLUR(2), SELECTION(3), INSERT(4), COMPOSITION(5), BACKSPACE(6), DELETE(7),
    PASTE(8), LINE_BREAK(9), REPLACE(10), UNDO(11), REDO(12)
}

internal data class EditorText(val value: String, val start: Int, val end: Int,
    val backward: Boolean, val markedStart: Int, val markedEnd: Int)

internal data class NativeEdit(val hit: NativeTap, val sequence: Long, val basedOn: Long,
    val intent: EditIntent, val text: EditorText)

/** Diagnostics never contain the value, clipboard data or password. */
data class EditorObservation(val phase: String, val viewId: Long, val sequence: Long,
    val command: Long, val intent: Int)

internal class EditorPlan private constructor(val surface: Long, val generation: Long,
    val revision: Long, val rows: List<Row>) {
    class Row(val view: Long, val command: Long, val through: Long, val flags: Int, val text: EditorText) {
        val focused get() = flags and 1 != 0
        val multiline get() = flags and 2 != 0
        val disabled get() = flags and 4 != 0 || flags and 64 == 0
        val readOnly get() = flags and 8 != 0
        val password get() = flags and 16 != 0
    }

    companion object {
        fun decode(bytes: ByteArray): EditorPlan {
            val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            require(bytes.size >= 32 && buffer.int == 0x31455044)
            val count = buffer.int
            val surface = buffer.long
            val generation = buffer.long
            val revision = buffer.long
            require(count in 1..16384 && buffer.remaining() >= count * 48)
            require(surface > 0 && generation > 0 && revision > 0)
            val rows = ArrayList<Row>(count)
            repeat(count) {
                require(buffer.remaining() >= 48)
                val view = buffer.long
                val command = buffer.long
                val through = buffer.long
                val flags = buffer.int
                val start = buffer.int
                val end = buffer.int
                val mark = buffer.int
                val limit = buffer.int
                val length = buffer.int
                require(view > 1 && command > (rows.lastOrNull()?.command ?: 0L) && through >= 0)
                require(flags in 0..127 && length in 0..(1 shl 20) && length <= buffer.remaining())
                val index = buffer.position()
                val value = bytes.decodeToString(index, index + length, throwOnInvalidSequence = true)
                buffer.position(index + length)
                require(start in 0..end && end <= value.length)
                require(mark == -1 && limit == -1 || mark in 0..limit && limit <= value.length)
                rows.add(Row(view, command, through, flags,
                    EditorText(value, start, end, flags and 32 != 0, mark, limit)))
            }
            require(!buffer.hasRemaining())
            return EditorPlan(surface, generation, revision, rows)
        }
    }
}
