const appName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function text(value, name) {
  if (typeof value !== 'string' || !value.length || /[\u0000-\u001f]/.test(value)) {
    throw new TypeError('Invalid ' + name)
  }
  return value
}

// Source bytes cross once at document entry. The native runtime owns all later
// DOM, layout, storage, networking, policy and individual input operations.
export function encodeSource(source) {
  switch (source?.kind) {
    case 'url': return { kind:'url', url:text(source.url, 'URL') }
    case 'app': {
      const { appId, channel } = source
      if (!appName.test(text(appId, 'app ID')) || (channel !== undefined && !appName.test(text(channel, 'channel')))) {
        throw new TypeError('Invalid app input')
      }
      return { kind:'app', appId, ...(channel !== undefined && { channel }) }
    }
    case 'document':
      if (!(source.content instanceof Uint8Array)) throw new TypeError('Expected document bytes')
      return { kind:'document', baseURL:text(source.baseURL, 'base URL'), content:Array.from(source.content) }
    default: throw new TypeError('Unknown source kind')
  }
}

export function commands(send) {
  return Object.freeze({
    open(appId, channel) { send(encodeSource({ kind:'app', appId, channel })) },
    loadURL(url) { send(encodeSource({ kind:'url', url })) },
    load(document) { send(encodeSource({ ...document, kind:'document' })) },
    back() { send({ kind:'back' }) },
    forward() { send({ kind:'forward' }) },
    retry() { send({ kind:'retry' }) },
    cancel() { send({ kind:'cancel' }) },
    dispose() { send({ kind:'dispose' }) }
  })
}
