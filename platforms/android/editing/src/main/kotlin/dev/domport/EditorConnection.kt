package dev.domport

import android.annotation.TargetApi
import android.view.KeyEvent
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.TextAttribute

internal open class EditorConnection(target: InputConnection,
    protected val field: DomportEditText, protected val token: Long) : InputConnectionWrapper(target, true) {
    private var batches = 0
    private var retired = false

    // Only this wrapper can sever the forwarding path. An IME must not be
    // able to point an expired wrapper at the new editable.
    final override fun setTarget(target: InputConnection?) {
        throw SecurityException("The editor owns its input connection")
    }

    override fun beginBatchEdit(): Boolean {
        if (retired || !super.beginBatchEdit()) return false
        batches++
        return true
    }

    override fun endBatchEdit(): Boolean {
        if (retired || batches == 0) return false
        batches--
        return super.endBatchEdit()
    }

    fun retire() {
        if (retired) return
        retired = true
        try {
            // Balance the old connection's nesting before a successor is
            // issued. Closing the old EditableInputConnection here would
            // finish the composition shared with the successor.
            while (batches > 0) {
                batches--
                super.endBatchEdit()
            }
        } finally {
            super.setTarget(RetiredInputConnection)
        }
    }

    override fun closeConnection() {
        if (retired) return
        try {
            field.transaction(token, EditIntent.COMPOSITION) {
                batches = 0
                super.closeConnection()
                true
            }
        } finally {
            field.connectionClosed(this)
        }
    }

    protected fun insertion(value: CharSequence?): EditIntent =
        if (value?.toString() == "\n") EditIntent.LINE_BREAK else EditIntent.INSERT

    override fun setComposingText(text: CharSequence?, newCursorPosition: Int) =
        field.transaction(token, EditIntent.COMPOSITION) { super.setComposingText(text, newCursorPosition) }

    override fun setComposingRegion(start: Int, end: Int) =
        field.transaction(token, EditIntent.COMPOSITION) { super.setComposingRegion(start, end) }

    override fun finishComposingText() =
        field.transaction(token, EditIntent.COMPOSITION) { super.finishComposingText() }

    override fun commitText(text: CharSequence?, newCursorPosition: Int) =
        field.transaction(token, insertion(text)) { super.commitText(text, newCursorPosition) }

    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int) =
        field.transaction(token, if (beforeLength > 0) EditIntent.BACKSPACE else EditIntent.DELETE) {
            super.deleteSurroundingText(beforeLength, afterLength)
        }

    override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) =
        field.transaction(token, if (beforeLength > 0) EditIntent.BACKSPACE else EditIntent.DELETE) {
            super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
        }

    override fun setSelection(start: Int, end: Int) =
        field.transaction(token, EditIntent.SELECTION) { super.setSelection(start, end) }

    override fun sendKeyEvent(event: KeyEvent) =
        field.transaction(token, keyIntent(event.keyCode) ?: EditIntent.INSERT) { super.sendKeyEvent(event) }
}

@TargetApi(33)
internal class ModernEditorConnection(target: InputConnection, field: DomportEditText, token: Long) :
    EditorConnection(target, field, token) {
    override fun setComposingText(text: CharSequence, newCursorPosition: Int, attr: TextAttribute?) =
        field.transaction(token, EditIntent.COMPOSITION) { super.setComposingText(text, newCursorPosition, attr) }

    override fun setComposingRegion(start: Int, end: Int, attr: TextAttribute?) =
        field.transaction(token, EditIntent.COMPOSITION) { super.setComposingRegion(start, end, attr) }

    override fun commitText(text: CharSequence, newCursorPosition: Int, attr: TextAttribute?) =
        field.transaction(token, insertion(text)) { super.commitText(text, newCursorPosition, attr) }

    @TargetApi(34)
    override fun replaceText(start: Int, end: Int, text: CharSequence, newCursorPosition: Int,
        attr: TextAttribute?) = field.transaction(token, EditIntent.REPLACE) {
        super.replaceText(start, end, text, newCursorPosition, attr)
    }
}
