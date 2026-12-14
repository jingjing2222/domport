package dev.domport.performance

import android.graphics.Color
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.ColorDrawable
import android.view.View
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView
import dev.domport.DomportView
import dev.domport.NativeRuntime
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

// A parent can paint one revision before its nested document. Use the
// independently calibrated frame for this exact phase. A streaming first
// frame never waits for the withheld tail. The offline verifier still
// compares every recorded label and its actual pixel coverage.
internal class SceneInventory(frame: JSONObject) {
    private val area = frame.getJSONObject("marker").getJSONArray("rect").rect()
    private val required = labels(frame.getJSONArray("items"), true)

    private fun labels(items: JSONArray, template: Boolean): ExtraLabels {
        val result = ExtraLabels()
        for (i in 0 until items.length()) {
            val item = items.getJSONObject(i)
            if (template && item.getString("kind") != "text") continue
            if (!RectF.intersects(area, item.getJSONArray("rect").rect())) continue
            result.add(item.getInt("frameDepth"), item.optBoolean("marker"), item.getBoolean("owner"),
                item.getString("color"), item.getString("text"))
        }
        return result
    }

    fun matches(scope: JSONObject) = required.matches(labels(scope.getJSONArray("labels"), false))
}

private fun View.inside(container: View): Boolean {
    var node: View? = this
    while (node != null) {
        if (node === container) return true
        node = node.parent as? View
    }
    return false
}

private fun visible(child: View, root: View): RectF? {
    val global = Rect()
    val holder = Rect()
    if (!child.isShown || child.alpha<=0.01f || !child.isAttachedToWindow ||
        !child.getGlobalVisibleRect(global) || !root.getGlobalVisibleRect(holder) || !global.intersect(holder)) return null
    val s=root.resources.displayMetrics.density
    return RectF((global.left-holder.left)/s,(global.top-holder.top)/s,
        (global.right-holder.left)/s,(global.bottom-holder.top)/s)
}

private fun RectF.near(other: RectF): Boolean = abs(left-other.left)<=1 && abs(top-other.top)<=1 &&
    abs(width()-other.width())<=1 && abs(height()-other.height())<=1

// Measure the exact native widgets for the current presentation. Keep a
// separate visible receipt for generated labels and child browsing contexts.
private class Region(val root: View, val cell: View, val color: String, val element: JSONObject) {
    val bounds=relative(cell,root)
    val background=rgba((cell as? PaintedBox)?.fill ?: (cell.background as? ColorDrawable)?.color ?: Color.TRANSPARENT)
    val labels=JSONArray()
    val seen=mutableSetOf<View>()
    private val words=mutableListOf<String>()
    private var foreground=false

    fun append(child:TextView, id:Long, owner:Boolean, depth:Int, marker:Boolean, expected:String?):Boolean {
        if (owner!=(depth==0 && !marker) || !seen.add(child)) return false
        val text=child.text.toString().squash()
        if(text.isEmpty() || (expected!=null && text!=expected.squash())) return false
        val rect=visible(child,root) ?: return false
        if(!RectF.intersects(bounds,rect)) return false
        val ink=rgba(child.currentTextColor)
        if(owner){words.add(text);foreground=foreground||ink==color}
        labels.put(record("view" to id.toString(),"text" to text,"rect" to rect.values(),"color" to ink,
            "owner" to owner,"marker" to marker,"frameDepth" to depth))
        return true
    }

    fun finish(document: View, host:String): JSONObject? {
        if (!foreground || words.isEmpty() || visible(cell,root)==null) return null
        val images=JSONArray()
        for(child in document.views().filterIsInstance<ImageView>()) {
            if(child.drawable!=null && visible(child,root)!=null) images.put(relative(child,root).values())
        }
        return record("text" to words.joinToString(" ").squash(),"rect" to bounds.values(),"background" to background,
            "color" to color,"images" to images,"enabled" to cell.isEnabled,
            "scope" to record("host" to host,"element" to element,"labels" to labels))
    }
}

private fun painted(document: NativeScene, root:View,target:JSONObject,tap:Boolean):JSONObject? {
    val boxes=document.painted.withIndex().filter { (_, pair) ->
        val (item,child)=pair
        child is PaintedBox && item.getInt("frameDepth")==0 && child.represents(target) &&
            if(tap) relative(child,root).near(target.getJSONArray("rect").rect()) else item.optBoolean("ownerRoot")
    }
    val box=boxes.singleOrNull() ?: return null
    val (source,node)=box.value
    val element=record("view" to (box.index+1).toString(),"tag" to source.getString("tag"),
        "id" to source.getString("id"),"selector" to target.getString("selector"))
    val result=Region(root,node,rgba((node as PaintedBox).foreground),element)
    for((index,pair) in document.painted.withIndex()) {
        val (item,child)=pair
        if(child !is TextView || child.text.isBlank()) continue
        val depth=item.getInt("frameDepth")
        val marker=item.optBoolean("marker")
        if(tap && (depth!=0||marker||!node.represents(item))) continue
        val owner=tap || item.getBoolean("owner")
        if(!owner && depth==0 && !marker)continue
        if(!owner || tap) {
            val clip=visible(child,root) ?: continue
            if(!RectF.intersects(result.bounds,clip))continue
        }
        if(!result.append(child,(index+1).toLong(),owner,depth,marker,null))return null
    }
    return result.finish(document,"native")
}

internal class SceneScope {
    var last=JSONObject()
    fun read(document:View,root:View,runtime:NativeRuntime?,target:JSONObject,tap:Boolean,done:(JSONObject?)->Unit) {
        if(document is NativeScene){done(painted(document,root,target,tap));return}
        require(document is DomportView && runtime!=null)
        val generation=document.generation
        val revision=document.revision
        val selector=target.getString("selector")
        last=record("fault" to "revision","generation" to generation.toString(),"revision" to revision.toString())
        runtime.observeScene(generation,revision,selector) { bytes ->
            val receipt=if(bytes!=null && document.generation==generation && document.revision==revision)
                JSONObject(bytes.decodeToString()) else null
            done(receipt?.let { mounted(document,root,target,it) })
        }
    }

    private fun mounted(document:DomportView,root:View,target:JSONObject,receipt:JSONObject):JSONObject?{
        if(receipt.getLong("generation")!=document.generation || receipt.getLong("revision")!=document.revision ||
            receipt.getString("selector")!=target.getString("selector"))return null
        val info=receipt.getJSONObject("element")
        val view=info.getLong("view")
        last.put("fault","element")
        if(info.getString("tag")!=target.getString("tag") || info.getString("id")!=target.getString("id"))return null
        val node=document.nativeView(view)?:return null
        val layout=info.getJSONArray("rect")
        val element=record("view" to view.toString(),"tag" to info.getString("tag"),"id" to info.getString("id"),
            "selector" to receipt.getString("selector"),"generation" to document.generation.toString(),
            "revision" to document.revision.toString(),"layout" to layout)
        val result=Region(root,node,info.getString("color"),element)
        last.put("fault","geometry").put("layout",layout).put("measured",result.bounds.values())
            .put("color",result.color).put("background",result.background)
        if(!result.bounds.near(layout.rect())||result.background!=info.getString("background"))return null
        for(key in listOf("content","extras")){
            val rows=receipt.getJSONArray(key)
            val owner=key=="content"
            for(i in 0 until rows.length()){
                val item=rows.getJSONObject(i)
                val id=item.getLong("view")
                last.put("fault","label").put("view",id.toString())
                val child=document.nativeView(id) as? TextView ?: return null
                if(!owner && (!child.inside(node)||visible(child,root)?.let {RectF.intersects(result.bounds,it)}!=true))continue
                if(!child.inside(node)||!result.append(child,id,owner,item.optInt("frameDepth"),item.optBoolean("marker"),
                    item.getString("text")))return null
            }
        }
        last.put("fault","unaccounted")
        for(child in node.views().filterIsInstance<TextView>()){
            if(child !is EditText && child.text.isNotBlank() && child !in result.seen &&
                visible(child,root)?.let {RectF.intersects(result.bounds,it)}==true)return null
        }
        last.put("fault","foreground").put("labels",result.labels.length())
        return result.finish(document,"domport")
    }
}
