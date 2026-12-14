import assert from 'node:assert/strict'

// Android persists a row at a time before publishing a batch. iOS publishes
// complete cells and saves its own partial records on an incomplete transfer.
export function startupProgress(groups,sha,platform) {
  assert(platform==='android'||platform==='ios')
  let cell=0, failures=0
  const pending=[]
  const countFailed=statuses=>statuses.filter(status=>status==='FAIL').length
  function check(row,index) {
    assert(groups[cell] && index<groups[cell].length)
    assert.equal(row.sha,sha)
    assert.deepEqual(row.trial,groups[cell][index])
    assert(row.status==='PASS'||row.status==='FAIL')
    return row.status
  }
  return {
    onRow(row) {
      assert.equal(platform,'android')
      pending.push(check(row,pending.length))
    },
    finish(rows) {
      assert(Array.isArray(rows) && groups[cell] && rows.length===groups[cell].length)
      const statuses=Array.from(rows,check)
      if(platform==='android') assert.deepEqual(statuses,pending)
      failures+=countFailed(statuses)
      pending.length=0
      cell++
    },
    interruption(unavailable) {
      const failedRows=failures+countFailed(pending)
      return {status:unavailable && !failedRows?'BLOCKED':'FAIL',acceptance:false,
        completedCells:cell,partialRows:pending.length,failedRows}
    }
  }
}
