package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EditorPublicationTest {
    @Test
    fun activateWaitsForTheDocumentPublicationEvenAfterTheEditorEcho() {
        val pending = mutableListOf<() -> Unit>()
        val sent = mutableListOf<Long>()
        val publication = EditorPublication()
        var sequence = 2L
        fun save() = publication.afterEdits({ pending.add(it) }) { sent.add(sequence) }
        save()
        assertEquals(listOf(2L), sent)
        publication.edited()
        publication.edited()
        save()
        assertEquals(listOf(2L), sent)
        sequence = 3
        pending.removeFirst()()
        assertEquals(listOf(2L, 3L), sent)
        save()
        assertTrue(pending.isEmpty())
        assertEquals(listOf(2L, 3L, 3L), sent)
    }

    @Test
    fun anOlderActivationCannotSaveTheNextEdit() {
        val pending = mutableListOf<() -> Unit>()
        val publication = EditorPublication()
        val sent = mutableListOf<Int>()
        publication.edited()
        publication.afterEdits({ pending.add(it) }) { sent.add(1) }
        publication.edited()
        publication.afterEdits({ pending.add(it) }) { sent.add(2) }
        pending.removeFirst()()
        assertTrue(sent.isEmpty())
        pending.removeFirst()()
        assertEquals(listOf(2), sent)
    }

    @Test
    fun deferredActivationRequiresTheExactUnchangedVirtualTarget() {
        fun button(node: Long = 5, view: Long = 5, name: String = "Save", flags: Int = 0,
            actions: Int = SemanticAction.ACTIVATE, x: Float = 0f) =
            AccessibilityPlan.Entry(node, view, SemanticRole.BUTTON, flags, actions,
                AccessibilityPlan.Frame(x, 20f, 100f, 60f), name, "", "", emptyList())
        val before = button()
        assertTrue(before.sameTarget(button()))
        assertFalse(before.sameTarget(null))
        assertFalse(before.sameTarget(button(node = 6)))
        assertFalse(before.sameTarget(button(view = 0)))
        assertFalse(before.sameTarget(button(name = "Delete")))
        assertFalse(before.sameTarget(button(flags = SemanticState.DISABLED)))
        assertFalse(before.sameTarget(button(actions = 0)))
        assertFalse(before.sameTarget(button(x = 12f)))
    }
}
