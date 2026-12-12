import assert from 'node:assert/strict'

// These suites also have a development probe for the two disposable
// hosted roles. Dedicated task runs and all acceptance stages always
// execute the full entry from tasks.json.
const development = new Set(['W06','S06','S07','S08','O06'])
export function integrationEntry(task, summary, env=process.env) {
  const smoke = summary.mode === 'integration' && summary.stage === 'integration' &&
    env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    development.has(task.id)
  if (!smoke) return {entry:task.entry,smoke:false}
  assert.match(task.entry,/^tests\/[a-z0-9/-]+\/run\.mjs$/)
  return {entry:task.entry.replace(/run\.mjs$/, 'hosted.mjs'),smoke:true}
}

export function verifyDevelopment(receipt, summary) {
  assert.equal(receipt.smoke,true)
  assert.equal(receipt.acceptance,false)
  assert.equal(receipt.stage,'integration')
  assert.equal(receipt.stage,summary.stage)
  assert.equal(receipt.platform,summary.platform)
  assert.equal(receipt.sha,summary.sha)
  assert.equal(summary.mode,'integration')
}
