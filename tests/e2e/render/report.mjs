import assert from 'node:assert/strict'
import { basename, isAbsolute } from 'node:path'

// Derive the command from the archived invocation. The output can move
// between runners, but the recorded arguments must still name this input.
export function invocation(log,{platform,stage,sha}) {
  const [node,...args]=JSON.parse(log.toString().split('\n',1)[0])
  assert.equal(basename(node),'node')
  const target=args.at(-1)
  assert(isAbsolute(target) && basename(target)==='native')
  assert(['integration','w13','candidate','main'].includes(stage))
  assert.deepEqual(args,['tests/e2e/render/'+platform+'.mjs','--stage',stage,
    '--platform',platform,'--sha',sha,'--out',target])
  return ['node',...args].join(' ')
}

// Compare JSON values after the same serialization that produced the
// report. This also requires the exact ordered list of frames and hashes.
export function verifyRecorded(file,bytes,derived) {
  const actual=JSON.parse(bytes)
  assert.deepEqual(actual,JSON.parse(JSON.stringify(derived)),'Unexpected render report '+file)
}
