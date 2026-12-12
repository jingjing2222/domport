import { writeFileSync } from 'node:fs'
import { diagnostic, stableJSON } from '../../../../contracts/codegen/shared.mjs'

// An installed npm package is never evidence of a registered host method.
// Consume the slots observed in the host's registeredMethods snapshot.
export function provides(catalog, target, registered, { allowTestProbes = false } = {}) {
  if (catalog.format !== 1 || !['ios', 'android'].includes(target) || !Array.isArray(registered)) {
    throw diagnostic('DP113', 'Invalid registration snapshot')
  }
  const remaining = new Set(registered)
  if (remaining.size !== registered.length) throw diagnostic('DP113', 'Duplicate registration')
  const features = []
  for (const c of catalog.contracts) {
    const methods = c.methods.filter(m => remaining.delete(m.slot)).map(m => m.id)
    if (!methods.length) continue
    if (!c.targets.includes(target) || (c.testOnly && !allowTestProbes)) {
      throw diagnostic('DP113', 'Registration forbidden on this target ' + c.id)
    }
    features.push({ id: c.id, major: c.major, minor: c.minor, methods })
  }
  if (remaining.size) throw diagnostic('DP113', 'Unknown registered method')
  return { format: 1, target, features }
}

export function writeProvides(path, ...snapshot) {
  writeFileSync(path, stableJSON(provides(...snapshot)))
}
