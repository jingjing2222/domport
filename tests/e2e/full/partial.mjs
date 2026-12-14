import assert from 'node:assert/strict'
import { artifact, digest, matrix, validateProof } from '../../harness/evidence.mjs'

const status = ['PASS', 'NOT RUN', 'BLOCKED', 'FAIL']
export function worst(cells) {
  assert(cells.length > 0)
  const values = cells.map(cell => {
    const rank = status.indexOf(cell.status)
    assert(rank >= 0, 'Invalid outcome')
    return rank
  })
  return status[Math.max(...values)]
}

// Keep independently validated cells after an interrupted or nonzero run.
// Only validateMatrix and the paired audit can authorize a complete run.
export function partial(out, report, expected) {
  const exact = (object, keys) => assert.deepEqual(Object.keys(object).sort(), [...keys].sort())
  for (const field of ['stage', 'sha', 'platform', 'head', 'base']) assert.equal(report[field], expected[field])
  exact(report.checks, matrix.checks)
  function visit(cell, check, site, mode) {
    assert.equal(cell.sha, expected.sha)
    const raw = artifact(out, cell.evidence)
    assert(status.includes(cell.status))
    if (cell.status !== 'PASS') {
      assert.equal(typeof cell.reason, 'string')
      assert(cell.reason.trim())
    } else {
      if (cell.sha256) assert.equal(cell.sha256, digest(raw))
      if (check !== 'wordpress' || mode) validateProof(out, JSON.parse(raw), {
        stage: expected.stage, platform: expected.platform, sha: expected.sha, check, case: site, mode })
    }
  }
  for (const [check, cell] of Object.entries(report.checks)) {
    visit(cell, check)
    if (check !== 'wordpress') continue
    exact(cell.cases, matrix.wordpressCases)
    for (const [site, record] of Object.entries(cell.cases)) {
      visit(record, check, site)
      exact(record.modes, matrix.wordpressModes)
      for (const [mode, observation] of Object.entries(record.modes)) visit(observation, check, site, mode)
      // An interrupted parent can have its own failure, but it cannot
      // report a better outcome than an already observed child.
      assert.equal(worst([record, ...Object.values(record.modes)]), record.status)
    }
    assert.equal(worst([cell, ...Object.values(cell.cases)]), cell.status)
  }
  const outcome = worst(Object.values(report.checks))
  assert.notEqual(outcome, 'PASS', 'Nonzero runner claimed a passing matrix')
  return outcome
}
