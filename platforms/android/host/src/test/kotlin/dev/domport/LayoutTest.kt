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
