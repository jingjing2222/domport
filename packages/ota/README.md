# @domport/ota

Run the packager in the deployment environment with Node 24 or newer.
It works on the output directory of an existing web build. The web
application does not import this package. Both platforms receive the same
bytes. Keep the signing keys and TLS identity outside the output directory.

```js
import { pack, signChannel, deployment } from '@domport/ota'

const registration = {
  app:'catalog', channel:'stable', origin:'https://catalog.example',
  mount:'/app/', engine:'0.1.0', abi:1
}
const host = { ...registration, targets: { android: installedAndroid, ios: installedIOS } }
const artifact = await pack({
  directory:'dist', host, privateKey,
  release:{ ...registration, version:21, firstScreen:['initial.json'] },
  headers:{ 'index.html':[['content-security-policy',"default-src 'self'"]] }
})
const announcement = signChannel(artifact,{host,privateKey})
// On a separate server, using only public verification keys:
const { server, publish } = deployment({ tls, host, publicKey, rollbackKey })
publish(artifact.bytes,announcement)
server.listen(8443,'127.0.0.1')
```

Supply Node Ed25519 KeyObjects and a TLS key/certificate pair. Inputs named
installedAndroid and installedIOS are codegen capability manifests filtered
to the methods actually registered in those binaries. Exclude test probes.
A required feature must match its major, minimum minor and method set on
both targets. An optional feature may be absent. The native application
policy and per-invocation grants remain authoritative. No file in a release
can install a native method, issue permission, or select a different origin.

The inventory includes all regular, non-hidden files. Use a clean output
directory containing only public assets. The packager follows known HTML,
CSS, manifest and module references, including literal dynamic imports,
URL-based module assets and simple import maps. List other required paths
such as generated filenames or public initial data explicitly in
`firstScreen`. Arbitrary runtime code cannot be statically enumerated.
Omit secrets, mutable user data, symlinks and hardlinks. Text must be UTF-8.
The supported MIME table and permitted response headers are in policy.js
and format.js. Preserve repeated headers as ordered lower-case pairs.
Static dependencies must fit the registered HTTPS mount. Dynamic API
responses remain network requests. A signed query maps only its exact bytes.

## Wire contract

All envelopes start with four ASCII domain bytes, a little-endian u32 JSON
byte count, canonical UTF-8 JSON with recursively sorted keys and integer
numbers, then a 64-byte Ed25519 signature over the preceding bytes. Raw
public keys are 32 bytes. The JSON, index and payload limits are independent.

* DPK1 covers the manifest. Payloads follow the signature, concatenated in
  ascending UTF-8 path order with no padding. Each record signs size, SHA-256,
  response headers, MIME, relative path and allowed queries. The entry,
  dependencies, ABI, engine, OS targets, schema and requirements are signed.
* DPC1 announces one immutable package by SHA-256 and byte length. The
  channel is at `/v1/apps/<app>/channels/<channel>.dpc`. The package is at
  `/v1/releases/<sha256>.dpk` on the pinned distribution origin. Use ETags,
  conditional GET and single byte ranges with If-Range for resumable updates.
* DPR1 authorizes one downgrade between exact release hashes and versions,
  bound to an app, channel, origin, mount and a window of at most seven days.
  Pass the result of `approveRollback(from,to,{privateKey,notBefore,expires})`
  as `approval` to signChannel, using an independent approval key and Unix
  seconds. The DPC1 record carries the approval in hexadecimal. Both releases
  must read each other's data schema. An expired rollback stops being served.

Publication validates the entire package before swapping the channel in
memory. Persist signed packages and announcements in the deployment system
and restore them in release order on server restart. The server accepts GET
and HEAD only. It has no administration endpoint. Native installations must
independently enforce persisted high-water marks and verify downloaded
packages even when TLS and deployment checks succeed.

Run `node --test tests/ota/pack/*.test.mjs` from the workspace root.
Tests create ephemeral key material, exercise a real loopback HTTPS listener
and remove all temporary files without logging credentials.
