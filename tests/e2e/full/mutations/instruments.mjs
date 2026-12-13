// Faults in the measurement drivers have their own score. They never
// change test definitions, fixtures or expectations.
const node=file=>({group:'node',command:['node','--test','--test-reporter=tap',file]})
export const suites={
  scene:node('tests/performance/android/index.test.mjs'),
  startup:node('tests/bench-startup/verify.test.mjs'),
  gateway:node('tests/e2e/wordpress/recordings.test.mjs'),
  warmups:node('tests/performance/scenes/verify.test.mjs')
}

const controller='tests/bench-startup/android/control.mjs'
const measure='tests/bench-startup/verify.mjs'
const proxy='tests/sites/wordpress/gateway.mjs'
export const cases=[
  { id:"scene-binding", suite:"scene", path:controller,
    defect:"A new WebView renderer inherits the identity seen before collection.",
    test:"scene sampling binds",
    from:"last:last?.map(label)",
    to:"last:first?.map(label)" },
  { id:"renderer-substitution", suite:"startup", path:controller,
    defect:"An equally sized renderer list hides that a different process was measured.",
    test:"PSS snapshots bind",
    from:"||current.ids.some((id,i)=>id!==ids[i])",
    to:"" },
  { id:"pid-reused", suite:"startup", path:controller,
    defect:"A recycled PID owned by another package passes the ownership check.",
    test:"the PSS channel checks",
    from:"[ \"$dp_memory_owner\" = \"${appId}\" ]",
    to:"[ -n \"$dp_memory_owner\" ]" },
  { id:"late-pss", suite:"startup", path:measure,
    defect:"A measurement starting on time but ending after the deadline counts as punctual.",
    test:"display proof requires",
    from:"collected-body<=5_500_000_000n",
    to:"at-body<=5_500_000_000n" },
  { id:"early-pss", suite:"startup", path:measure,
    defect:"Only the end of a memory sample is checked, so early timer callbacks pass.",
    test:"display proof requires",
    from:"at-body>=5_000_000_000n&&collected-body",
    to:"collected-body" },
  { id:"variable-clock", suite:"startup", path:measure,
    defect:"One matching interval is enough to classify a changing display as fixed.",
    test:"frame duration requires",
    from:"periods.every(p=>Math.abs(p*hz/1e9-1)<=.05)",
    to:"periods.some(p=>Math.abs(p*hz/1e9-1)<=.05)" },
  { id:"percentile-offset", suite:"startup", path:measure,
    defect:"The percentile index treats a one-based rank as zero-based.",
    test:"nearest-rank bounds",
    from:"Math.ceil(fraction*values.length)-1",
    to:"Math.min(values.length-1,Math.ceil(fraction*values.length))" },
  { id:"arbitrary-frame", suite:"gateway", path:proxy,
    defect:"Replay treats an unrelated HTML document beside the static frame as repeatable.",
    test:"a delayed static frame",
    from:"field-notes\\/forecast\\.html$",
    to:"field-notes\\/[^/]+\\.html$" },
  { id:"unchecked-frame", suite:"gateway", path:proxy,
    defect:"A replay without session observations serves the static page twice.",
    test:"a delayed static frame",
    from:"staticFile(target.pathname,!!scope.session)",
    to:"staticFile(target.pathname,true)" },
  { id:"warmups-approved", suite:"warmups", path:"tests/performance/scenes/verify.mjs",
    defect:"A rehearsal receives a passing verdict with zero measured rounds.",
    test:"physical diagnostics preserve",
    from:"status: 'BLOCKED', warmupsOnly: true",
    to:"status: 'PASS', warmupsOnly: true" }
]
