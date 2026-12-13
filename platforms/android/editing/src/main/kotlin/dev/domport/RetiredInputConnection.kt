package dev.domport

import android.annotation.TargetApi
import android.os.Bundle
import android.view.KeyEvent
import android.view.inputmethod.CompletionInfo
import android.view.inputmethod.CorrectionInfo
import android.view.inputmethod.ExtractedTextRequest
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputContentInfo

/** Once a keyboard connection has been replaced even a read must not
 * reach the live Editable. No View or Activity is retained by this target. */
internal object RetiredInputConnection : InputConnection {
    override fun beginBatchEdit() = false
    override fun endBatchEdit() = false
    override fun closeConnection() = Unit
    override fun clearMetaKeyStates(states: Int) = false
    override fun commitCompletion(text: CompletionInfo?) = false
    @TargetApi(25)
    override fun commitContent(content: InputContentInfo, flags: Int, opts: Bundle?) = false
    override fun commitCorrection(info: CorrectionInfo?) = false
    override fun commitText(text: CharSequence?, position: Int) = false
    override fun deleteSurroundingText(before: Int, after: Int) = false
    override fun deleteSurroundingTextInCodePoints(before: Int, after: Int) = false
    override fun finishComposingText() = false
    override fun getCursorCapsMode(requested: Int) = 0
    override fun getExtractedText(request: ExtractedTextRequest?, flags: Int) = null
    override fun getHandler() = null
    override fun getSelectedText(flags: Int) = null
    override fun getTextAfterCursor(length: Int, flags: Int) = null
    override fun getTextBeforeCursor(length: Int, flags: Int) = null
    override fun performContextMenuAction(id: Int) = false
    override fun performEditorAction(id: Int) = false
    override fun performPrivateCommand(action: String?, data: Bundle?) = false
    override fun reportFullscreenMode(enabled: Boolean) = false
    override fun requestCursorUpdates(mode: Int) = false
    override fun sendKeyEvent(event: KeyEvent?) = false
    override fun setComposingRegion(start: Int, end: Int) = false
    override fun setComposingText(text: CharSequence?, position: Int) = false
    override fun setSelection(start: Int, end: Int) = false
}
