package dev.domport.extensions

import dev.domport.generated.*

// Controlled platform failures test classification only. They are deliberately
// separate from the real View calls in the device record.
object FeedbackChecks {
    fun run(): List<String> {
        val rows = mutableListOf<String>()
        var calls = 0
        fun checkResult(expected: NativeResult<Unit>, available: Boolean = true,
                        permission: Boolean = true, enabled: Boolean = true,
                        action: () -> Boolean = { error("unexpected native dispatch") }) {
            val adapter = AndroidHaptics({ available }, { permission }, { enabled },
                Feedback { _, invoked -> invoked(); calls++; action() }) { rows.add(it.outcome) }
            check(adapter.selectionChanged() == expected)
        }
        checkResult(NativeResult.Denied(DomportDenial.PERMISSION), permission = false)
        checkResult(NativeResult.Denied(DomportDenial.POLICY), enabled = false)
        checkResult(NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED), available = false)
        check(calls == 0)
        checkResult(NativeResult.Denied(DomportDenial.PERMISSION)) { throw SecurityException() }
        checkResult(NativeResult.Unavailable(DomportUnavailable.UNSUPPORTED)) { throw UnsupportedOperationException() }
        checkResult(NativeResult.Failed("haptics.execution")) { throw IllegalStateException() }
        checkResult(NativeResult.Failed("haptics.not_performed")) { false }
        checkResult(NativeResult.Ok(Unit)) { true }
        check(calls == 5)
        return rows
    }
}
