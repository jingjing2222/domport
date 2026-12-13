import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const stages = new Set(['taken','queued','document','observed','main','reply'])
const actions = new Set(['hello','redraw','open','back','forward','retry','cancel',
  'inspect','reveal','edit','dispose'])
const ownerId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// This is an acceptance-only transport. Never include a command payload,
// response, profile, cookie, query, or raw ADB error in a diagnostic.
function parse(raw) {
  try { return JSON.parse(raw) } catch { throw new Error('Malformed Android response') }
}

export function mailbox({publish, read, progress, kind, now = () => performance.now(), wait = delay}) {
  let session, owner, busy = false, counter = 0
  return async function command(op, request = {}) {
    if (!actions.has(op)) throw new Error('Unknown Android operation')
    if (busy) throw new Error('Overlapping Android operations')
    if (op === 'hello') {
      session = randomUUID()
      owner = undefined
    } else if (!owner) throw new Error('Android handshake required')
    const id = ++counter
    const sameRequest = ack => ack?.session === session && ack.id === id && ack.op === op
    const end = now() + 25000
    let polls = 0
    async function failed(reason) {
      let stage = 'unclaimed'
      try {
        const raw = await progress()
        if (raw) {
          const marker = parse(raw)
          if (!sameRequest(marker) || (owner && marker.owner !== owner)) stage = 'stale'
          else stage = stages.has(marker.stage) ? marker.stage : 'unknown'
        }
      } catch { stage = 'unavailable' }
      throw new Error('Android '+op+' '+reason+' at '+stage+' (command '+id+', polls '+polls+')')
    }
    busy = true
    try {
      try { await publish({...request, session, id, op, owner}) }
      catch { return await failed('publish failed') }
      while (now() < end) {
        let raw
        polls++
        try { raw = await read(Math.ceil(end - now())) }
        catch { return await failed('read failed') }
        if (now() >= end) break
        if (raw === '') {
          await wait(Math.min(30, end - now()))
          continue
        }
        const reply = parse(raw)
        if (!sameRequest(reply) || !ownerId.test(reply.owner) || (owner && reply.owner !== owner)) {
          return await failed('mismatched response')
        }
        if (reply.error) {
          const type = /^[A-Za-z]+(?:Error|Exception)$/.test(reply.error) ? reply.error : 'error'
          const line = Number.isSafeInteger(reply.line) ? reply.line : '?'
          throw new Error('Android '+op+' failed '+type+' at '+line)
        }
        if (reply.kind !== kind || reply.nativeClass !== 'dev.domport.DomportView') {
          throw new Error('Wrong Android surface')
        }
        owner = reply.owner
        delete reply.session
        delete reply.owner
        delete reply.op
        if (op === 'dispose') owner = undefined
        return reply
      }
      return await failed('timed out')
    } finally { busy = false }
  }
}
