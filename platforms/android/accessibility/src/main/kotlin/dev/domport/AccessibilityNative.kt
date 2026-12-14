package dev.domport

import android.graphics.Rect
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToInt

internal object AccessibilityNative {
    @JvmStatic external fun action(handle: Long, surface: Long, generation: Long, revision: Long,
        sequence: Long, node: Long, time: Long, action: Int): Int
    @JvmStatic external fun plan(handle: Long, generation: Long, status: IntArray): ByteArray?
}

internal enum class SemanticRole(val nativeClass: String) {
    TEXT("TextView"), HEADING("TextView"), BUTTON("Button"), LINK("TextView"), IMAGE("ImageView"),
    EDITOR("EditText"), CHECKBOX("CheckBox"), RADIO("RadioButton"), SWITCH("Switch"),
    SLIDER("SeekBar"), PROGRESS("ProgressBar"), GROUP("FrameLayout"), LIST("ListView"),
    ITEM("TextView"), STATUS("TextView"), SCROLL("ScrollView"), TAB("Button"), OPTION("CheckedTextView"),
    COMBOBOX("Spinner"), ALERT("TextView")
}

internal object SemanticState {
    const val DISABLED = 1
    const val SELECTED = 2
    const val CHECKED = 4
    const val MIXED = 8
    const val EXPANDED = 16
    const val COLLAPSED = 32
    const val REQUIRED = 64
    const val READ_ONLY = 128
    const val SECURE = 256
    const val MULTILINE = 512
    const val PRESSED = 1024
    const val INVALID = 2048
    const val POLITE = 4096
    const val ASSERTIVE = 8192
    const val CURRENT = 16384
    const val FOCUSED = 32768
}

internal object SemanticAction {
    const val ACTIVATE = 1
    const val FOCUS = 2
    const val INCREMENT = 4
    const val DECREMENT = 8
    const val FORWARD = 16
    const val BACKWARD = 32
}

internal data class AccessibilityRequest(val surface: Long, val generation: Long, val revision: Long,
    val sequence: Long, val node: Long, val time: Long, val action: Int)

data class AccessibilityObservation(val phase: String, val sequence: Long,
    val node: Long, val view: Long, val action: Int)

internal class AccessibilityPlan private constructor(val surface: Long, val generation: Long,
    val revision: Long, val sequence: Long, val entries: List<Entry>) {
    data class Frame(val x: Float, val y: Float, val width: Float, val height: Float) {
        fun rect(scale: Float): Rect = Rect((x * scale).roundToInt(), (y * scale).roundToInt(),
            ((x + width) * scale).roundToInt(), ((y + height) * scale).roundToInt())
    }
    class Entry(val node: Long, val view: Long, val role: SemanticRole, private val flags: Int,
        private val actions: Int, val frame: Frame, val name: String, val value: String, val hint: String,
        val fragments: List<Frame>) {
        fun sameTarget(other: Entry?): Boolean = this === other || other != null &&
            node == other.node && view == other.view && role == other.role && flags == other.flags &&
            actions == other.actions && frame == other.frame && name == other.name && value == other.value &&
            hint == other.hint && fragments == other.fragments

        fun has(bits: Int) = flags and bits != 0
        fun permits(action: Int) = !has(SemanticState.DISABLED) && actions and action != 0
    }
    companion object {
        fun decode(bytes: ByteArray): AccessibilityPlan {
            val buffer = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            fun frame(): Frame {
                require(buffer.remaining() >= 16)
                val value = Frame(buffer.float, buffer.float, buffer.float, buffer.float)
                require(value.x.isFinite() && value.y.isFinite() && value.width.isFinite() && value.width > 0 &&
                    value.height.isFinite() && value.height > 0)
                return value
            }
            fun string(length: Int): String {
                require(length in 0..buffer.remaining())
                val start = buffer.position()
                buffer.position(start + length)
                return bytes.decodeToString(start, start + length, throwOnInvalidSequence = true)
            }
            require(bytes.size >= 40 && buffer.int == 0x31415044)
            val count = buffer.int
            val surface = buffer.long
            val generation = buffer.long
            val revision = buffer.long
            val sequence = buffer.long
            require(count in 0..16384 && count * 60 <= buffer.remaining())
            require(surface > 0 && generation > 0 && revision > 0 && sequence > 0)
            val seen = HashSet<Long>(count)
            val entries = List(count) {
                require(buffer.remaining() >= 60)
                val node = buffer.long
                val view = buffer.long
                val role = buffer.int
                val flags = buffer.int
                val actions = buffer.int
                val parts = buffer.int
                require(node > 0 && seen.add(node) && view >= 0 && role in 1..SemanticRole.entries.size)
                require(flags in 0..65535 && actions in 0..63 && parts in 0..4096)
                val rect = frame()
                val first = buffer.int
                val second = buffer.int
                val third = buffer.int
                require(flags and SemanticState.SECURE == 0 || second == 0)
                Entry(node, view, SemanticRole.entries[role - 1], flags, actions, rect,
                    string(first), string(second), string(third), List(parts) { frame() })
            }
            require(!buffer.hasRemaining())
            return AccessibilityPlan(surface, generation, revision, sequence, entries)
        }
    }
}
