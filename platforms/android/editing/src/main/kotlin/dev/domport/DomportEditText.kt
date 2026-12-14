package dev.domport

import android.content.Context
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.view.ContentInfo
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.EditText

/** The OS owns composing spans, selection handles and native editing. A text
 * watcher covers hardware keyboards and accessibility input. During IME calls
 * the wrapper suppresses intermediate callbacks until spans are final. */
internal class DomportEditText(context: Context) : EditText(context) {
    private var coordinator: EditorCoordinator? = null
    var viewId = 0L
        private set
    var command = 0L
        private set
    var sequence = 0L
    private var previous: EditorText? = null
    private var depth = 0
    private var configuration = -1
    private var connection = 0L
    private var readOnly = false
    private var issued: EditorConnection? = null

    private fun disconnect() {
        val old = issued
        issued = null
        connection++
        old?.retire()
    }

    fun connectionClosed(source: EditorConnection) {
        if (issued === source) disconnect()
    }

    override fun onDetachedFromWindow() {
        disconnect()
        super.onDetachedFromWindow()
    }


    init {
        isFocusable = false
        onFocusChangeListener = OnFocusChangeListener { _, focused ->
            if (!focused) disconnect()
            changed(if (focused) EditIntent.FOCUS else EditIntent.BLUR)
        }
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(value: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(value: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(value: Editable?) { changed(EditIntent.INSERT) }
        })
    }

    fun retire() {
        coordinator = null
        disconnect()
        clearFocus()
        sequence = 0L
        command = 0L
        previous = null
        isFocusable = false
        isFocusableInTouchMode = false
    }

    fun install(row: EditorPlan.Row, owner: EditorCoordinator) {
        coordinator = owner
        viewId = row.view
        command = row.command
        isEnabled = !row.disabled
        val config = row.flags and (2 or 8 or 16)
        if (configuration != config) {
            disconnect()
            configuration = config
            readOnly = row.readOnly
            setSingleLine(!row.multiline)
            inputType = InputType.TYPE_CLASS_TEXT or when {
                row.multiline -> InputType.TYPE_TEXT_FLAG_MULTI_LINE
                row.password -> InputType.TYPE_TEXT_VARIATION_PASSWORD
                else -> InputType.TYPE_TEXT_VARIATION_NORMAL
            }
            if (readOnly) keyListener = null
        }
        // A controlled echo must not replace the Editable. Its span objects
        // carry IME metadata that a string copy cannot reproduce.
        val live = text!!
        if (BaseInputConnection.getComposingSpanStart(live) < 0 || row.text.markedStart < 0) {
            if (row.text.markedStart < 0 && BaseInputConnection.getComposingSpanStart(live) >= 0) {
                BaseInputConnection.removeComposingSpans(live)
            }
            if (!row.text.value.contentEquals(live)) setText(row.text.value)
        }
        val focused = row.focused && !row.disabled
        if (!focused && isFocused) clearFocus()
        // W07 first runs the cancelable mousedown handler. Only its accepted
        // focus command may start an IME connection.
        isFocusableInTouchMode = focused
        isFocusable = focused
        if (focused && !isFocused && requestFocus() && !readOnly) {
            post {
                if (isFocused && isAttachedToWindow && coordinator != null && !readOnly) {
                    context.getSystemService(InputMethodManager::class.java)?.showSoftInput(this, 0)
                }
            }
        }
        if (BaseInputConnection.getComposingSpanStart(text!!) < 0) {
            val start = if (row.text.backward) row.text.end else row.text.start
            val end = if (row.text.backward) row.text.start else row.text.end
            if (selectionStart != start || selectionEnd != end) setSelection(start, end)
        }
        previous = capture()
    }

    private fun capture(): EditorText {
        val value = text!!
        val start = selectionStart.coerceIn(0, value.length)
        val end = selectionEnd.coerceIn(0, value.length)
        return EditorText(value.toString(), minOf(start, end), maxOf(start, end), start > end,
            BaseInputConnection.getComposingSpanStart(value), BaseInputConnection.getComposingSpanEnd(value))
    }

    private fun changed(intent: EditIntent) {
        val owner = coordinator ?: return
        if (depth != 0 || owner.applying) return
        val state = capture()
        if (intent != EditIntent.FOCUS && intent != EditIntent.BLUR && previous == state) return
        previous = state
        owner.submit(this, intent, state)
    }

    fun transaction(token: Long, intent: EditIntent, apply: () -> Boolean): Boolean {
        if (token != connection || coordinator == null || !isAttachedToWindow || !isFocused || !isEnabled || readOnly) return false
        depth++
        try { return apply() }
        finally {
            depth--
            changed(intent)
        }
    }

    override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
        disconnect()
        if (readOnly || !isEnabled || !isFocused || coordinator == null || !isAttachedToWindow) return null
        val target = super.onCreateInputConnection(info) ?: return null
        val wrapper = if (Build.VERSION.SDK_INT >= 33) ModernEditorConnection(target, this, connection)
        else EditorConnection(target, this, connection)
        issued = wrapper
        return wrapper
    }

    override fun onSelectionChanged(start: Int, end: Int) {
        super.onSelectionChanged(start, end)
        changed(EditIntent.SELECTION)
    }

    @android.annotation.TargetApi(31)
    override fun onReceiveContent(payload: ContentInfo): ContentInfo? {
        if (payload.source != ContentInfo.SOURCE_CLIPBOARD) return super.onReceiveContent(payload)
        var remainder: ContentInfo? = payload
        transaction(connection, EditIntent.PASTE) {
            remainder = super.onReceiveContent(payload)
            true
        }
        return remainder
    }

    override fun onTextContextMenuItem(id: Int): Boolean {
        val intent = when (id) {
            android.R.id.paste, android.R.id.pasteAsPlainText -> EditIntent.PASTE
            android.R.id.undo -> EditIntent.UNDO
            android.R.id.redo -> EditIntent.REDO
            android.R.id.cut -> EditIntent.BACKSPACE
            else -> return super.onTextContextMenuItem(id)
        }
        return transaction(connection, intent) { super.onTextContextMenuItem(id) }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        val intent = keyIntent(keyCode) ?: return super.onKeyDown(keyCode, event)
        return transaction(connection, intent) { super.onKeyDown(keyCode, event) }
    }
}

internal fun keyIntent(code: Int): EditIntent? = when (code) {
    KeyEvent.KEYCODE_DEL -> EditIntent.BACKSPACE
    KeyEvent.KEYCODE_FORWARD_DEL -> EditIntent.DELETE
    KeyEvent.KEYCODE_ENTER -> EditIntent.LINE_BREAK
    KeyEvent.KEYCODE_PASTE -> EditIntent.PASTE
    else -> null
}
