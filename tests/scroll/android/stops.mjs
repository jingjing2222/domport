import assert from 'node:assert/strict'

// Visual rectangles of the three exposed panes in tests/scroll/assets/fixture.js.
// The rotated pane is scaled along its local Y axis before the quarter turn.
const panes = new Map([
  [2, [0, 0, 300, 410]],
  [75, [0, 454, 100, 490]],
  [80, [220, 454, 300, 490]]
])

export function verifyScrollStops(tree, pkg, { originX, originY, density }) {
  assert([originX, originY, density].every(Number.isFinite) && density > 0)
  const exposed = []
  const seen = new Set()
  for (const [tag] of tree.matchAll(/<node\b[^>]*>/g)) {
    const fields = new Map()
    for (const [, name, value] of tag.matchAll(/\s([\w:-]+)\s*=\s*"([^"]*)"/g)) {
      assert(!fields.has(name), 'duplicate XML attribute ' + name)
      fields.set(name, value)
    }
    if (fields.get('package') !== pkg) continue
    const resource = fields.get('resource-id') ?? ''
    // A hidden viewport still exists on the native touch path. It must
    // not reappear here, even as a non-scrollable accessibility element.
    assert.notEqual(resource, pkg + ':id/domport_5')
    const scroll = fields.get('class') === 'android.widget.ScrollView'
    const prefix = pkg + ':id/domport_'
    const id = resource.startsWith(prefix) ? Number(resource.slice(prefix.length)) : NaN
    if (!scroll && !panes.has(id)) continue
    assert(scroll && panes.has(id) && resource === prefix + id, 'unexpected viewport ' + resource)
    assert(!seen.has(id), 'duplicate viewport ' + id)
    seen.add(id)
    assert.equal(fields.get('scrollable'), 'true')
    const edges = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(fields.get('bounds'))
    assert(edges, 'missing screen bounds ' + id)
    panes.get(id).forEach((css, index) => {
      const px = (index % 2 ? originY : originX) + css * density
      assert(Math.abs(Number(edges[index + 1]) - px) <= 1, 'viewport ' + id + ' edge ' + index)
    })
    exposed.push(id)
  }
  assert.deepEqual(exposed, [...panes.keys()])
}
