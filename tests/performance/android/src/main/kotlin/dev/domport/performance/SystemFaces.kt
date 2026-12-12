package dev.domport.performance

import android.graphics.fonts.Font
import android.graphics.fonts.SystemFonts
import java.nio.ByteOrder

// Check name ID 6 of the selected TTC face, not a family alias. A variable
// font can be listed at multiple axis values for the same physical face.
private fun postScript(font: Font): String? = runCatching {
    val data = font.buffer.duplicate().order(ByteOrder.BIG_ENDIAN)
    fun u16(offset: Int) = data.getShort(offset).toInt() and 65535
    val index = font.ttcIndex
    val start = if (data.getInt(0)==0x74746366) {
        require(index in 0 until data.getInt(8))
        data.getInt(12+4*index)
    } else {
        require(index==0)
        0
    }
    val n = u16(start+4)
    require(n in 1..256)
    val table = (0 until n).map { start+12+16*it }.single { data.getInt(it)==0x6e616d65 }
    val names = data.getInt(table+8)
    val length = data.getInt(table+12)
    require(names>=0 && length in 6..(data.limit()-names))
    val count = u16(names+2)
    require(count<=4096 && 6+count*12<=length)
    val strings = u16(names+4)
    val found = mutableSetOf<String>()
    for(i in 0 until count){
        val at = names+6+12*i
        if (u16(at+6)!=6 || (u16(at)!=0 && u16(at)!=3)) continue
        val size = u16(at+8)
        val first = strings+u16(at+10)
        require(size in 2..126 && size%2==0 && first+size<=length)
        val buf=ByteArray(size)
        data.position(names+first)
        data.get(buf)
        val text=String(buf,Charsets.UTF_16BE)
        require(text.matches(Regex("[a-zA-Z0-9_.+-]{1,63}")))
        found.add(text)
    }
    found.single()
}.getOrNull()

internal class SystemFaces {
    private val byName by lazy {
        SystemFonts.getAvailableFonts().distinctBy { it.file to it.ttcIndex }
            .filter { it.file!=null }.groupBy { postScript(it) }
    }

    fun name(font: Font): String? {
        val path=font.file ?: return null
        val name=postScript(font) ?: return null
        val selected=byName[name]?.singleOrNull() ?: return null
        return name.takeIf { selected.file==path && selected.ttcIndex==font.ttcIndex }
    }
}
