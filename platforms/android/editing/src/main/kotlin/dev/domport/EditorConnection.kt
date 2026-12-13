package dev.domport

import android.annotation.TargetApi
import android.view.KeyEvent
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.TextAttribute

internal open class EditorConnection(target: InputConnection,
    protected val field: DomportEditText, protected val token: Long) : InputConnectionWrapper(target, false) {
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
