import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { patch } from '../stage.mjs'

function instrument(project) {
  const file = name => join(project,'platforms/ios/Runtime',name+'.swift')
  const worker = file('DocumentThread')
  const owner = file('DomportDocumentRuntime')
  const add = (path,marker,extra) => patch(path,marker,marker+extra)
  add(worker,'enum DocumentCommand: Sendable {','\n    case inspectRemote(Data)')
  add(worker,'enum DocumentOutput: Sendable {','\n    case remoteSnapshot(Data?)')
  const tick = '        case .remoteTick:'
  patch(worker,tick,`        case .inspectRemote(let query):
            var output = DpBuffer()
            let status = query.withUnsafeBytes { raw in
                dp_test_observe_remote(handle, DpBytes(data: raw.bindMemory(to: UInt8.self).baseAddress,
                                                       len: raw.count), &output)
            }
            guard status == DP_OK else { deliver(.remoteSnapshot(nil)); return }
            let data = output.data.map { Data(bytes: $0, count: output.len) }
            guard check(dp_release_buffer(output.token),"snapshotRelease") else { return }
            deliver(.remoteSnapshot(data))
`+tick)
  add(owner,'    private let inbox = DocumentInbox()',`
    private var snapshot: (@MainActor (Data?) -> Void)?
    public func inspectRemote(_ query: Data, receive: @escaping @MainActor (Data?) -> Void) {
        precondition(snapshot == nil)
        snapshot = receive
        inbox.send(.inspectRemote(query))
    }`)
  add(owner,'        switch output {',`
        case let .remoteSnapshot(data):
            let completion = snapshot
            snapshot = nil
            completion?(data)`)
}

export function buildIOS({project,work,sha},out) {
  instrument(project)
  const runtime = join(project,'platforms/ios/Runtime')
  const destination = join(project,'platforms/ios/RuntimeTests/App/RuntimePlayground.swift')
  const swift = name => readFileSync(new URL(name+'.swift',import.meta.url),'utf8')
  writeFileSync(destination,swift('RuntimePlayground')+'\n'+swift('RemoteControl'))
  const log = openSync(join(out,'ios-build.log'),'w')
  const run = (tool,args) => execFileSync(tool,args,{cwd:project,timeout:1200000,stdio:['ignore',log,log],
    env:{...process.env,DOMPORT_REMOTE_TEST_CA:'1'}})
  try {
    run(join(runtime,'build-xcframework.sh'),[join(runtime,'DomportCore.xcframework')])
    run('xcodebuild',['-project','examples/ios/DomportPlayground.xcodeproj','-scheme','DomportPlayground',
      '-configuration','Debug','-destination','generic/platform=iOS Simulator','-jobs','2',
      '-derivedDataPath',join(work,'sdk'),'ARCHS=arm64','PRODUCT_BUNDLE_IDENTIFIER=dev.domport.sitechecks',
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DOMPORT_RUNTIME','DOMPORT_BUILD_SHA='+sha,
      'DOMPORT_RUNNER='+(process.env.RUNNER ?? 'local-arm64'),'build'])
  } finally { closeSync(log) }
  const app = join(work,'sdk/Build/Products/Debug-iphonesimulator/DomportPlayground.app')
  const symbols = execFileSync('xcrun',['nm','-gj',join(app,'DomportPlayground.debug.dylib')],{encoding:'utf8',maxBuffer:48<<20})
  for (const name of ['load_url','test_observe_remote','remote_step_with_cache','release_buffer']) {
    if (!symbols.split('\n').includes('_dp_'+name)) throw new Error('Missing linked entry point '+name)
  }
  return app
}
