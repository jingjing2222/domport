package dev.domport

import org.junit.Assert.assertEquals
import org.junit.Test

class CssFamiliesTest {
    @Test
    fun genericSansUsesTheDocumentLanguageIndependentlyOfTheUi() {
        for (ui in listOf(java.util.Locale.KOREA, java.util.Locale.US, java.util.Locale.JAPAN)) {
            for (tag in listOf("", "en", "und", "zh-Hant", "ko-Latn", "xyzzy")) {
                assertEquals("$ui / $tag", false, CssFamilies.useKoreanSans(tag, ui))
            }
            for (tag in listOf("ko", "KO-kr", "ko-Hang", "ko-Kore-KR")) {
                assertEquals("$ui / $tag", true, CssFamilies.useKoreanSans(tag, ui))
            }
            assertEquals(ui.language == "ko", CssFamilies.useKoreanSans(null, ui))
        }
    }

    @Test
    fun malformedLanguageExtensionsCannotPromoteAKoreanPrefix() {
        for (tag in listOf("ko-u", "ko-KR-x", "ko-Latn-u", "ko-123456789", "ko-u-ca-x")) {
            assertEquals(tag, java.util.Locale.ROOT, CssFamilies.documentLocale(tag))
            assertEquals(tag, false, CssFamilies.useKoreanSans(tag, java.util.Locale.KOREA))
        }
        for (tag in listOf("ko-u-ca-gregory", "ko-Hang-KR-x-reader", "ko-Kore-u-nu-latn")) {
            assertEquals(tag, true, CssFamilies.useKoreanSans(tag, java.util.Locale.US))
        }
    }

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
