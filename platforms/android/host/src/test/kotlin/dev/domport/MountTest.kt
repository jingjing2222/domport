package dev.domport

import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

class MountTest {
    private fun fixture(n: Int) = File("../../../contracts/fixtures/mount-$n.bin").readBytes()
    private val empty = Props(null, null, null)
    private fun tx(base: Long, vararg ops: Op) = Batch(7, 1, base, base + 1, ops.toList())
    private fun reject(action: () -> Unit) { assertThrows(IllegalArgumentException::class.java, action) }
    @Test fun decodeValidateAndApplyAllThreeFixtures() {
        val tree = MountTree(7, 1)
        for (i in 1..3) {
            val bytes = fixture(i)
            val buffer = ByteBuffer.allocate(bytes.size + 1).put(0).put(bytes).apply { flip(); position(1) }
            val batch = Dpm1.decode(buffer)
            assertEquals(1, buffer.position())
            assertEquals(ByteOrder.BIG_ENDIAN, buffer.order())
            val stage = tree.Transaction(batch, 2.625f)
            assertEquals(i - 1L, tree.revision)
            stage.commit()
            assertEquals(i.toLong(), tree.revision)
            reject { tree.Transaction(batch, 2.625f) }
        }
        tree.Transaction(tx(3, Op.Create(2, ViewKind.BOX, empty)), 1f).commit()
    }
    @Test fun rejectEveryTruncationInvalidLengthsAndUnknownFlags() {
        for (n in 1..3) {
            val bytes = fixture(n)
            for (i in bytes.indices) reject { Dpm1.decode(ByteBuffer.wrap(bytes, 0, i)) }
            reject { Dpm1.decode(ByteBuffer.wrap(bytes + 0.toByte())) }
        }
        for (position in listOf(0, 4, 40, 49, 50)) {
            val bytes = fixture(1)
            bytes[position] = 127
            reject { Dpm1.decode(ByteBuffer.wrap(bytes)) }
        }
        val invalid = ByteBuffer.wrap(fixture(1)).order(ByteOrder.LITTLE_ENDIAN)
        invalid.putFloat(51, Float.NaN)
        reject { Dpm1.decode(invalid) }
        val packet = ByteBuffer.allocate(55).order(ByteOrder.LITTLE_ENDIAN)
            .put(fixture(2), 0, 49).put(4).putInt(1).put(0x80.toByte())
        packet.flip()
        reject { Dpm1.decode(packet) }
        packet.putInt(50, Int.MAX_VALUE)
        reject { Dpm1.decode(packet) }
    }
    @Test fun validateMovesAndRollbackBeforeMutation() {
        val tree = MountTree(7, 1)
        val create = Op.Create(2, ViewKind.BOX, empty)
        val initial = tx(0, create, Op.Insert(2, 1, 0, false))
        reject { tree.Transaction(initial.copy(surface = 8), 1f) }
        reject { tree.Transaction(initial.copy(generation = 2), 1f) }
        tree.Transaction(initial, 1f).commit()
        reject { tree.Transaction(tx(1, Op.Remove(2), Op.Destroy(2), create), 1f) }
        reject { tree.Transaction(tx(1, Op.Remove(2), Op.Insert(2, 1, 9, false)), 1f) }
        reject { tree.Transaction(tx(1, Op.Destroy(2)), 1f) }
        reject { tree.Transaction(tx(1, Op.Remove(1)), 1f) }
        reject { tree.Transaction(tx(1, Op.Update(2, Props(null, null, "invalid"))), 1f) }
        val child = Op.Create(3, ViewKind.BOX, empty)
        val insert = Op.Insert(3, 2, 0, false)
        reject { tree.Transaction(tx(1, child, insert, Op.Insert(2, 3, 0, true)), 1f) }
        tree.Transaction(tx(1, child, insert, Op.Insert(3, 1, 0, true),
            Op.Update(1, Props(null, 0x0000ffff, null))), 1f).commit()
        assertEquals(2L, tree.revision)
    }
    @Test fun absoluteOverflowAfterAncestorMoveCannotChangeTheRevision() {
        val tree = MountTree(7, 1)
        fun position(x: Float) = Props(CssFrame(x, 0f, 10f, 10f), null, null)
        val near = position(700_000_000f)
        val parent = Op.Create(2, ViewKind.BOX, empty)
        val child = Op.Create(3, ViewKind.BOX, near)
        val neighbor = Op.Create(4, ViewKind.BOX, near)
        tree.Transaction(tx(0, parent, child, neighbor, Op.Insert(2, 1, 0, false),
            Op.Insert(3, 2, 0, false), Op.Insert(4, 1, 1, false)), 1f).commit()
        reject { tree.Transaction(tx(1, Op.Update(2, near)), 1f) }
        reject { tree.Transaction(tx(1, Op.Insert(2, 4, 0, true)), 1f) }
        assertEquals(1L, tree.revision)
        tree.Transaction(tx(1, Op.Update(2, position(20f))), 1f).commit()
    }
    @Test fun edgeRoundingIncludesNegativeHalves() {
        assertEquals(788, pixel(300f, 2.625f))
        assertEquals(525, pixel(200f, 2.625f))
        assertEquals(-3, pixel(-1.25f, 2f))
        assertEquals(3, pixel(1.25f, 2f))
        reject { pixel(Float.POSITIVE_INFINITY, 1f) }
    }
}
