package dev.domport

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class LayoutTest {
    @Test fun foregroundRequiresASeparateOptInAndTextBearingViews() {
        for (kind in 1..6) {
            val bytes = ByteBuffer.allocate(55).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(0x314d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
                put(1).putLong(2).put(kind.toByte()).put(128.toByte()).putInt(0x3152ae80)
                flip()
            }
            assertThrows(IllegalArgumentException::class.java) {
                Dpm1.decode(bytes, layout = true, fonts = true, clipping = true)
            }
            if (kind in listOf(2, 4, 5)) {
                val decoded = Dpm1.decode(bytes, foreground = true)
                assertEquals(0x3152ae80, (decoded.ops.single() as Op.Create).props.foreground)
            } else {
                assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(bytes, foreground = true) }
            }
            val prefix = bytes.duplicate().apply { limit(54) }
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(prefix, foreground = true) }
        }
    }

    @Test fun typographyRequiresNegotiationAndChecksAllStyleBytes() {
        fun packet(weight: Int = 650, italic: Int = 1, revision: Long = 0) =
            ByteBuffer.allocate(90).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(0x324d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
                put(3).putLong(2).put(0xa0.toByte()).putLong(revision).putFloat(17f)
                putInt(5).put("serif".encodeToByteArray()).putShort(weight.toShort()).put(italic.toByte())
                putInt(0x123456ff)
                flip()
            }
        fun decode(bytes: ByteBuffer) =
            Dpm1.decode(bytes, fonts = true, foreground = true, typography = true)
        val valid = packet()
        assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(valid, fonts = true, foreground = true) }
        val patch = (decode(valid).ops.single() as Op.Update).props
        assertEquals(0x123456ff, patch.foreground)
        assertEquals(ViewFont(0,17f,"serif",null,650,true,true), patch.font)
        for (weight in listOf(1, 400, 1000)) decode(packet(weight, 0, 3L shl 32))
        for (end in 0 until valid.remaining()) {
            val bytes = valid.duplicate().apply { limit(end) }
            assertThrows(IllegalArgumentException::class.java) { decode(bytes) }
        }
        for (invalid in listOf(packet(0), packet(1001), packet(-1), packet(italic = 2),
            packet(italic = 255), packet(revision = 1))) {
            assertThrows(IllegalArgumentException::class.java) { decode(invalid) }
        }
    }
    @Test fun languageRequiresDpm3AndValidBoundedTagsBeforeForeground() {
        fun packet(tag: String, magic: Int = 0x334d5044, length: Int? = null) =
            ByteBuffer.allocate(384).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(magic).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
                put(3).putLong(2).put(0xa0.toByte()).putLong(0).putFloat(17f)
                putInt(5).put("serif".encodeToByteArray()).putShort(650).put(1)
                if (magic == 0x334d5044) {
                    val bytes = tag.encodeToByteArray()
                    put((length ?: bytes.size).toByte()).put(bytes)
                }
                putInt(0x123456ff)
                flip()
            }
        fun decode(bytes: ByteBuffer) =
            Dpm1.decode(bytes, fonts = true, foreground = true, typography = true, language = true)
        for (tag in listOf("", "ko-KR", "zh-Hant", "es-419", "eng" + "-ab".repeat(84))) {
            val bytes = packet(tag)
            val decoded = try { decode(bytes) } catch (error: IllegalArgumentException) {
                throw AssertionError("Valid tag with ${tag.length} bytes was rejected", error)
            }
            val patch = (decoded.ops.single() as Op.Update).props
            assertEquals(ViewFont(0,17f,"serif",null,650,true,true,tag), patch.font)
            assertEquals(0x123456ff, patch.foreground)
            assertEquals(0, bytes.position())
            assertThrows(IllegalArgumentException::class.java) {
                Dpm1.decode(bytes, fonts = true, foreground = true, typography = true)
            }
            assertThrows(IllegalArgumentException::class.java) {
                Dpm1.decode(bytes, fonts = true, foreground = true, language = true)
            }
            for (end in 0 until bytes.remaining()) {
                val short = bytes.duplicate().apply { limit(end) }
                assertThrows(IllegalArgumentException::class.java) { decode(short) }
            }
        }
        for (tag in listOf("-ko", "ko-", "ko--KR", "ko_KR", "ko\u0000", "123", "ko-123456789", "한"))
            assertThrows(IllegalArgumentException::class.java) { decode(packet(tag)) }
        assertThrows(IllegalArgumentException::class.java) { decode(packet("ja", length = 255)) }
        assertThrows(IllegalArgumentException::class.java) { decode(packet("", 0x324d5044)) }
        val legacy = ByteBuffer.allocate(50).order(ByteOrder.LITTLE_ENDIAN).apply {
            putInt(0x314d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
            put(3).putLong(2).put(0)
            flip()
        }
        assertThrows(IllegalArgumentException::class.java) { decode(legacy) }
        // No font field, so only strict version negotiation can reject these.
        val previous = legacy.duplicate().order(ByteOrder.LITTLE_ENDIAN).apply { putInt(0, 0x324d5044) }
        assertThrows(IllegalArgumentException::class.java) { decode(previous) }
        val next = legacy.duplicate().order(ByteOrder.LITTLE_ENDIAN).apply { putInt(0, 0x334d5044) }
        assertThrows(IllegalArgumentException::class.java) {
            Dpm1.decode(next, fonts = true, typography = true)
        }
        assertThrows(IllegalArgumentException::class.java) {
            Dpm1.decode(next, fonts = true, language = true)
        }
        decode(next)
    }
    @Test fun fontNegotiationRejectsStaleOrMalformedFaces() {
        fun font(kind: Byte = 2, revision: Long = 7L shl 32, size: Float = 19f,
                 family: ByteArray = "serif".encodeToByteArray()): ByteBuffer =
            ByteBuffer.allocate(100 + family.size).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(0x314d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
                put(1).putLong(2).put(kind).put(32).putLong(revision).putFloat(size)
                putInt(family.size).put(family)
                flip()
            }
        val valid = font()
        assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(valid, layout = true) }
        val batch = Dpm1.decode(valid, layout = true, fonts = true)
        val decoded = (batch.ops.single() as Op.Create).props.font!!
        assertEquals("serif", decoded.family)
        assertEquals(19f, decoded.size, 0f)
        for (length in 0 until valid.remaining()) {
            val prefix = valid.duplicate().apply { limit(length) }
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(prefix, fonts = true) }
        }
        for (invalid in listOf(font(kind = 1), font(revision = 0), font(revision = (7L shl 32) + 1),
            font(size = Float.NaN), font(size = -1f), font(size = Float.POSITIVE_INFINITY),
            font(family = byteArrayOf(-1)), font(family = ByteArray(4097)), font(family = byteArrayOf(0)))) {
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(invalid, fonts = true) }
        }
    }
    private fun packet(key: Long = 42, kind: Byte = 3, component: Float = 17f, mask: Byte = 24): ByteBuffer =
        ByteBuffer.allocate(128).order(ByteOrder.LITTLE_ENDIAN).apply {
            putInt(0x314d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
            put(1).putLong(2).put(kind).put(mask).putLong(key)
            for (value in listOf(1f, 0f, 0f, 1f, 12f, component)) putFloat(value)
            flip()
        }

    @Test fun layoutFieldsRequireNegotiationAndValidateEveryComponent() {
        fun clip(axes: Int, kind: Byte = 1) =
            ByteBuffer.allocate(52).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(0x314d5044).putInt(1).putLong(7).putLong(1).putLong(0).putLong(1)
                put(1).putLong(2).put(kind).put(64).put(axes.toByte())
                flip()
            }
        for (axes in 0..3) {
            val bytes = clip(axes)
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(bytes, layout = true) }
            val decoded = Dpm1.decode(bytes, layout = true, clipping = true)
            assertEquals(axes, (decoded.ops.single() as Op.Create).props.clipping)
        }
        for (bytes in listOf(clip(4), clip(255), clip(1, 2), clip(2).apply { limit(51) })) {
            assertThrows(IllegalArgumentException::class.java) {
                Dpm1.decode(bytes, layout = true, clipping = true)
            }
        }
        val valid = packet()
        assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(valid) }
        val batch = Dpm1.decode(valid, layout = true)
        assertEquals(setOf(42L), batch.imageKeys())
        assertEquals(listOf(1f, 0f, 0f, 1f, 12f, 17f), (batch.ops.single() as Op.Create).props.transform)
        for (length in 0 until valid.remaining()) {
            val prefix = valid.duplicate().apply { limit(length) }
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(prefix, layout = true) }
        }
        for (invalid in listOf(packet(key = 0), packet(key = -1), packet(kind = 1), packet(mask = 56),
            packet(component = Float.NaN), packet(component = Float.POSITIVE_INFINITY))) {
            assertThrows(IllegalArgumentException::class.java) { Dpm1.decode(invalid, layout = true) }
        }
    }
}
