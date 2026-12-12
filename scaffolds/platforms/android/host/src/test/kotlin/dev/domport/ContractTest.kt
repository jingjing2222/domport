package dev.domport

import java.net.URI
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class ContractTest {
    @Test
    fun unlinkedEntriesAreUnavailable() {
        val host: DocumentHost = UnsupportedHost()
        val url = URI("https://example.invalid/")
        host.onFirstMount = { error("Unexpected mount") }
        host.onFirstContentPresented = { error("Unexpected presentation") }
        val calls = listOf<() -> Unit>(
            { host.open("sample") },
            { host.loadURL(url) },
            { host.load(LocalDocument(url, ByteArray(0))) },
        )
        for (call in calls) {
            val failure = assertThrows(UnsupportedOperationException::class.java) { call() }
            assertEquals("domport.host.unsupported", failure.message)
        }
        host.dispose()
        host.dispose()
        assertNull(host.onFirstMount)
        assertNull(host.onFirstContentPresented)
    }

    @Test
    fun callerCannotMutateEntryBytes() {
        val bytes = byteArrayOf(42)
        val document = LocalDocument(URI("https://example.invalid/"), bytes)
        bytes[0] = 17
        document.content()[0] = 23
        assertArrayEquals(byteArrayOf(42), document.content())
    }
}
