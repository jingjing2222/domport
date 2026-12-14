export function identifier(name, style = 'camel') {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^a-zA-Z0-9]+/).filter(Boolean)
  if (!words.length || /^\d/.test(words[0])) throw new TypeError('Invalid identifier ' + name)
  if (style === 'snake') return words.join('_').toLowerCase()
  if (!['camel', 'pascal'].includes(style)) throw new TypeError('Unknown name style')
  return words.map((word, i) => (style === 'camel' && !i ? word[0].toLowerCase() : word[0].toUpperCase()) + word.slice(1)).join('')
}

export function diagnostic(code, message, { file = '', line = 1, column = 1 } = {}) {
  return Object.assign(new Error(file + '(' + line + ',' + column + ') ' + code + ' ' + message),
    { code, file, line, column })
}

// Stable object ordering for snapshots. Declaration order in arrays is observable.
export function stableJSON(value) {
  return JSON.stringify(value, (_, v) => {
    if (v === null || Array.isArray(v) || typeof v !== 'object') return v
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
  }, 2) + '\n'
}
