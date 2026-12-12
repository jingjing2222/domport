package dev.domport

import android.view.View

/** Editor updates go through this path even when no geometry changed.
 * All state here belongs to the main Looper. */
internal class EditorCoordinator(private val host: DomportView, private val runtime: NativeRuntime,
    private val views: Map<Long, View>) {
    private var sequence = 0L
    var applying = false
        private set

    fun clear() {
        applying = true
        try {
            views.values.filterIsInstance<DomportEditText>().forEach { it.retire() }
            sequence = 0
        } finally { applying = false }
    }

    fun apply(plan: EditorPlan) {
        if (plan.surface != host.surfaceId || plan.generation != host.generation ||
            plan.revision != host.revision) return
        val targets = plan.rows.map { row -> row to (views[row.view] as DomportEditText) }
        val events = ArrayList<EditorObservation>(targets.size)
        applying = true
        try {
            for ((row, field) in targets) {
                val accept = field.sequence == row.through && field.command < row.command
                if (accept) field.install(row, this)
                events.add(EditorObservation(if (accept) "applied" else "stale", row.view,
                    row.through, row.command, 0))
            }
        } finally { applying = false }
        for (event in events) {
            if (host.generation != plan.generation) break
            host.onEditorObservation?.invoke(event)
        }
    }

    fun submit(field: DomportEditText, intent: EditIntent, text: EditorText) {
        if (applying || field.command <= 0 || views[field.viewId] !== field ||
            !field.isAttachedToWindow || host.revision == 0L) return
        val hit = NativeTap(host.surfaceId, host.generation, host.revision,
            field.viewId, 0f, 0f, System.nanoTime())
        field.sequence = ++sequence
        runtime.edit(NativeEdit(hit, sequence, field.command, intent, text))
        host.onEditorObservation?.invoke(EditorObservation(
            "submitted", field.viewId, sequence, field.command, intent.code))
    }
}
