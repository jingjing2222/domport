// testharness.js delivers its regular window callbacks to the embedder.
// This observer is installed at navigation commit before response bytes.
// The embedder disables the optional in-page report through setup() once
// the harness is available. This does not change tests or assertions.
(() => {
  const state = {started: false, complete: false, subtests: [], errors: []}
  const result = ({name, status, message, stack}) => ({name, status, message:message ?? null, stack})
  const snapshot = () => JSON.stringify(state)
  Object.defineProperties(globalThis, {
    __dp_wpt_snapshot: {value: snapshot},
    __dp_wpt_complete: {get: () => state.complete},
    start_callback: {value: () => { state.started = true }},
    result_callback: {value: test => state.subtests.push(result(test))},
    completion_callback: {value: (tests, status) => {
      state.subtests = Array.from(tests, result)
      state.harness = result(status)
      state.complete = true
    }}
  })
  addEventListener('error', event => {
    if (event.target === globalThis && state.errors.length < 32) {
      state.errors.push({
        message: String(event.message ?? event.error), filename: event.filename,
        line: event.lineno, column: event.colno, stack: event.error?.stack
      })
    }
  })
})()
