// Real Android emulator only. This suite is kept separate from JVM checks.
export const suites = {
  rollover: { group:'node', ime:true, command:['node','--test','--test-reporter=tap',
    'tests/e2e/full/mutations/ime-test.mjs'] }
}

const path='platforms/android/editing/src/main/kotlin/dev/domport/'
const test='an expired Android connection cannot disturb the next Korean composition'
export const cases = [
  { id:'retire-closes', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"Use the platform close method when handing off a connection, clearing the current composition.",
    from:"            super.setTarget(RetiredInputConnection)",
    to:"            super.closeConnection()\n            super.setTarget(RetiredInputConnection)" },
  { id:'retire-reads', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"Guard mutating methods but keep forwarding text queries to the live field.",
    from:"            super.setTarget(RetiredInputConnection)",
    to:"            // The token guards writes." },
  { id:'retire-batched', suite:'rollover', path:path+'DomportEditText.kt', test,
    defect:"Assume a platform close will arrive for every previous connection.",
    from:"        old?.retire()",
    to:"        // Await IME cleanup on close." },
  { id:'retire-slot', suite:'rollover', path:path+'DomportEditText.kt', test,
    defect:"Reuse an attachment's token when an input method reconnects to the same view.",
    from:"        disconnect()\n        if (readOnly || !isEnabled",
    to:"        if (readOnly || !isEnabled" },
  { id:'retire-ghost-begin', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"Report that an expired connection can still start a batch for deferred delivery.",
    from:"if (retired || !super.beginBatchEdit()) return false",
    to:"if (retired) return true\n        if (!super.beginBatchEdit()) return false" },
  { id:'retire-ghost-end', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"Acknowledge the old keyboard's late end after its batch has already been drained.",
    from:"if (retired || batches == 0) return false",
    to:"if (retired) return true\n        if (batches == 0) return false" },
  { id:'retire-late-release', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"End composing spans while unwinding the last nested edit.",
    from:"                super.endBatchEdit()\n",
    to:"                super.endBatchEdit()\n                if (batches == 0) super.finishComposingText()\n" },
  { id:'retire-erase', suite:'rollover', path:path+'EditorConnection.kt', test,
    defect:"Clear an active selection while disposing the previous input connection.",
    from:"            super.setTarget(RetiredInputConnection)",
    to:"            super.setSelection(0, 0)\n            super.setTarget(RetiredInputConnection)" }
]
