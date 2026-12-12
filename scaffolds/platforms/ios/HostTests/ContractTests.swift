import Domport
import Foundation
import Testing

@Test @MainActor func unlinkedEntriesAreUnavailable() throws {
    let host: any DocumentHost = UnsupportedHost()
    let url = try #require(URL(string: "https://example.invalid/"))
    host.onFirstMount = { _ in Issue.record("Unexpected mount") }
    host.onFirstContentPresented = { _ in Issue.record("Unexpected presentation") }
    #expect(throws: HostFailure.self) { try host.open("sample") }
    #expect(throws: HostFailure.self) { try host.loadURL(url) }
    #expect(throws: HostFailure.self) {
        try host.load(LocalDocument(baseURL: url, content: Data()))
    }
    host.dispose()
    host.dispose()
    #expect(host.onFirstMount == nil && host.onFirstContentPresented == nil)
}
