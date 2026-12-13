package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Test

class CssFamiliesTest {
    private fun pick(list: String): String = CssFamilies.select(list,
        { name -> mapOf("Local" to "file", "A, B" to "comma", "sans-serif" to "named-generic")[name] },
        { name -> if (name == "Available") "installed" else null },
        "android-ui", { "regional" }, "book", "code")

    @Test
    fun genericSansAndControlFontsStayDistinctInKorean() {
        assertEquals("regional", pick("sans-serif"))
        assertEquals("regional", pick("Missing, SANS-SERIF, system-ui"))
        assertEquals("android-ui", pick("system-ui, sans-serif"))
        assertEquals("android-ui", pick("Arial, sans-serif"))
        assertEquals("android-ui", pick("'Helvetica', sans-serif"))
        assertEquals("book", pick("serif, sans-serif"))
        assertEquals("code", pick("monospace, sans-serif"))
    }

    @Test
    fun quotedAndInstalledFacesKeepTheirPlaceInTheList() {
        assertEquals("named-generic", pick("'sans-serif', system-ui"))
        assertEquals("file", pick("'Local', sans-serif"))
        assertEquals("comma", pick("Missing, \"A, B\", sans-serif"))
        assertEquals("comma", pick("A\\, B, sans-serif"))
        assertEquals("installed", pick("Available, Local"))
        assertEquals("regional", pick("sans-serif, Local"))
        assertEquals("android-ui", pick("missing"))
    }

    @Test
    fun mountedPrefixesPreserveInstalledCandidatesAndTheScopedName() {
        assertEquals("Local", CssFamilies.registeredName("Available, Local"))
        assertEquals("A, B", CssFamilies.registeredName("Missing, \"A, B\""))
        assertEquals("sans-serif", CssFamilies.registeredName("'sans-serif'"))
        assertEquals(null, CssFamilies.registeredName("sans-serif"))
        assertEquals(null, CssFamilies.registeredName(""))
    }
}
