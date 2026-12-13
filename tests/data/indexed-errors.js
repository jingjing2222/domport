// Compare the order and final state with a fresh browser context. A thrown
// terminal handler must not change a committed transaction or stop another.
globalThis.idbTrace = []
function fail(where) {
  idbTrace.push(where)
  throw new Error('handler ' + where)
}
const open = indexedDB.open('handlers', 2)
open.onupgradeneeded = () => {
  open.result.createObjectStore('entries')
  open.transaction.oncomplete = () => fail('upgrade')
}
open.onsuccess = () => {
  const db = open.result
  const write = db.transaction('entries', 'readwrite')
  write.objectStore('entries').put('kept', 'key')
  write.oncomplete = () => {
    Object.defineProperty(write, 'transaction', { get() { throw new Error('unrelated getter') } })
    fail('complete')
  }
  const rollback = db.transaction('entries', 'readwrite')
  rollback.objectStore('entries').put('lost', 'key').onsuccess = () => rollback.abort()
  rollback.onabort = () => fail('abort')
  // A throwing callback on a live request still aborts that transaction.
  const fault = db.transaction('entries', 'readwrite')
  fault.objectStore('entries').put('also lost', 'key').onsuccess = () => fail('request')
  fault.onabort = () => idbTrace.push(fault.error.name)
  const listen = db.transaction('entries', 'readwrite')
  const observed = listen.objectStore('entries').put('listener write', 'key')
  observed.addEventListener('success', () => fail('observer'))
  listen.onabort = () => idbTrace.push(listen.error.name)
  const check = db.transaction('entries', 'readwrite')
  const request = check.objectStore('entries').get('key')
  request.onsuccess = () => idbTrace.push(request.result)
  check.oncomplete = () => {
    db.close()
    const old = indexedDB.open('handlers', 1)
    old.onerror = event => {
      event.preventDefault()
      const same = indexedDB.open('handlers', 2)
      same.onsuccess = () => {
        same.result.close()
        const remove = indexedDB.deleteDatabase('handlers')
        remove.onsuccess = () => {
          const next = indexedDB.open('independent')
          next.onsuccess = () => {
            next.result.close()
            idbTrace.push('done')
          }
          fail('delete')
        }
        fail('reopen')
      }
      fail(old.error.name)
    }
  }
}
