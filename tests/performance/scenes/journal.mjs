import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { artifact,digest } from '../../harness/evidence.mjs'

function identify(row,plan,count) {
  assert(count<plan.trials.length)
  assert(row.status==='PASS' || row.status==='FAIL')
  assert.equal(row.sha,plan.sha)
  assert.deepEqual(row.trial,plan.trials[count])
}

// Keep a digest of what the driver actually delivered, independently of the
// file on disk. An invalid row stays in the raw log but cannot extend it here.
export function trialJournal(dir,plan) {
  const file = join(dir,'trials.jsonl')
  const hash = createHash('sha256')
  let count=0, failed=0, bytes=0
  let attempted=false, invalid=false
  return {
    get attempted() { return attempted },
    get invalid() { return invalid },
    append(row) {
      assert(!invalid, 'A rejected trial cannot be retried')
      attempted = invalid = true
      assert(lstatSync(dir).isDirectory())
      if(count) assert(lstatSync(file).isFile())
      const raw = Buffer.from(JSON.stringify(row) + '\n')
      appendFileSync(file,raw,{ mode:0o600, flush:true, flag:count?'a':'wx' })
      identify(row,plan,count)
      hash.update(raw)
      bytes += raw.length
      count++
      if(row.status==='FAIL') failed++
      invalid = false
    },
    snapshot() {
      return { cell:plan.cell, calibration:plan.calibration===true, expected:plan.trials.length,
        count, failed, bytes, sha256:hash.copy().digest('hex'), acceptance:false }
    }
  }
}

// The caller supplies the independently known plan and directory. Never
// take a file path, acceptance verdict or continuation offset from a receipt.
export function verifyTrialJournal(dir,plan,receipt) {
  assert.equal(receipt.acceptance,false)
  assert.equal(receipt.cell,plan.cell)
  assert.equal(receipt.calibration,plan.calibration===true)
  assert.equal(receipt.expected,plan.trials.length)
  assert(lstatSync(dir).isDirectory())
  assert(lstatSync(join(dir,'trials.jsonl')).isFile())
  const data = artifact(dir,'trials.jsonl')
  assert.equal(data.length,receipt.bytes)
  assert.equal(digest(data),receipt.sha256)
  assert.equal(data.at(-1),10)
  const rows = data.toString('utf8').slice(0,-1).split('\n').map(line=>JSON.parse(line))
  assert.equal(rows.length,receipt.count)
  rows.forEach((row,i)=>identify(row,plan,i))
  assert.equal(rows.filter(row=>row.status==='FAIL').length,receipt.failed)
  return rows.length
}

// Keep completed failures across cell boundaries. Losing the device later
// cannot turn a measured regression into an availability-only interruption.
export function sceneProgress() {
  let pending, failed=false
  return {
    track(value) { pending=value },
    finish(status) {
      failed ||= status==='FAIL'
      pending=undefined
    },
    interrupted(unavailable) {
      let partial
      if(pending?.journal.attempted) {
        const { dir, plan, journal } = pending
        partial = journal.snapshot()
        try {
          verifyTrialJournal(dir,plan,partial)
          partial.verified = !journal.invalid
        } catch {
          partial.verified = false
        }
      }
      const blocked = unavailable && !failed && !partial?.failed && partial?.verified!==false
      return { status:blocked?'BLOCKED':'FAIL', acceptance:false, ...(partial && { partial }) }
    }
  }
}
