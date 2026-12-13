package dev.domport

/**
 * Main-looper state for activations immediately following an editor command.
 * Native editors can echo their value before the document publishes the
 * corresponding accessibility plan. Only the first action after an edit has
 * to wait behind the document work. No editor text is retained here.
 */
internal class EditorPublication {
    private var submitted = 0L
    private var published = 0L

    fun edited() { submitted++ }

    fun afterEdits(enqueue: (() -> Unit) -> Unit, action: () -> Unit) {
        val ticket = submitted
        if (published == ticket) {
            action()
            return
        }
        enqueue {
            if (ticket == submitted) {
                published = ticket
                action()
            }
        }
    }
}
