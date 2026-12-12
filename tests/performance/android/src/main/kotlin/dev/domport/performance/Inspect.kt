package dev.domport.performance

import android.graphics.Color
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.ColorDrawable
import android.view.View
import android.webkit.WebView
import android.widget.ImageView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs

internal fun relative(view: View, root: View): RectF {
    val pos = IntArray(2)
    val origin = IntArray(2)
    view.getLocationInWindow(pos)
    root.getLocationInWindow(origin)
    val scale = root.resources.displayMetrics.density
    val left = (pos[0]-origin[0])/scale
    val top = (pos[1]-origin[1])/scale
    return RectF(left,top,left+view.width/scale,top+view.height/scale)
}

private fun RectF.distance(other: RectF) =
    abs(left - other.left)+abs(top - other.top)+abs(right - other.right)+abs(bottom - other.bottom)

private fun nativeMarker(document: View, root: View, target: JSONObject): JSONObject? {
    val expected = target.getJSONArray("rect").rect()
    val text = target.getString("text").squash()
    val views = document.views().filter { it !== root && it.getGlobalVisibleRect(Rect()) }.toList()
    val labels = views.filterIsInstance<TextView>().filter { it.text.isNotBlank() }
    val normalize = { s: String -> s.filterNot { it.isWhitespace() } }
    val single = labels.filter { normalize(it.text.toString())==normalize(text) }
        .minByOrNull { relative(it,root).distance(expected) }
    val content = if (single!=null) listOf(single) else labels.filter {
        val actual = relative(it,root)
        expected.contains(actual.centerX(),actual.centerY())
    }
    if (text.isNotEmpty() && content.isEmpty()) return null
    val label = content.joinToString(" ") { it.text.toString() }.squash()
    // Distinct nested elements can have identical geometry, e.g. a body
    // containing only a colored paragraph in a still-open response. Prefer
    // the native box for that element and read its actual post-layout fill.
    val declared = views.filterIsInstance<PaintedBox>().filter { it.represents(target) }
    val candidates = if (declared.isNotEmpty()) declared else views
    val cell = candidates.filter { v ->
        if (v === single) return@filter true
        val bounds = relative(v,root)
        content.all {
            val p = relative(it,root)
            bounds.contains(p.centerX(),p.centerY())
        }
    }.minByOrNull { relative(it,root).distance(expected) } ?: return null
    val bounds = relative(cell,root)
    val background = (cell as? PaintedBox)?.fill ?: (cell.background as? ColorDrawable)?.color ?: Color.TRANSPARENT
    val color = (single ?: content.firstOrNull())?.currentTextColor ?: Color.TRANSPARENT
    val images = JSONArray()
    for (image in views.filterIsInstance<ImageView>()) {
        if (image.drawable != null) images.put(relative(image,root).values())
    }
    return record("text" to label,"color" to rgba(color),"background" to rgba(background),"images" to images,
        "rect" to bounds.values(),"enabled" to (cell.isEnabled && single?.isEnabled != false))
}

internal fun inspect(document: View, root: View, target: JSONObject, done: (JSONObject?) -> Unit) {
    if (document !is WebView) {
        done(nativeMarker(document,root,target))
        return
    }
    val selector = JSONObject.quote(target.getString("selector"))
    document.evaluateJavascript("""(()=>{
        const e=document.querySelector($selector);
        if(!e)return null;
        const s=getComputedStyle(e),r=e.getBoundingClientRect();
        if(!r.width||!r.height||s.visibility==='hidden'||Number(s.opacity)===0)return null;
        const color=v=>{
          const [r,g,b,a=1]=v.match(/[\d.]+/g).map(Number);
          return '#'+[r,g,b,a*255].map(x=>Math.round(x).toString(16).padStart(2,'0')).join('');
        };
        const images=Array.from(document.images).filter(img=>img.complete&&img.naturalWidth>0)
          .map(img=>img.getBoundingClientRect()).filter(r=>r.width>0&&r.height>0&&r.right>0&&r.bottom>0&&r.left<innerWidth&&r.top<innerHeight)
          .map(r=>[r.x,r.y,r.width,r.height]);
        return {text:e.innerText.trim().replace(/\s+/g,' '),rect:[r.x,r.y,r.width,r.height],images,
          enabled:!e.disabled,color:color(s.color),background:color(s.backgroundColor),
          fontsReady:document.fonts.status==='loaded',viewport:[innerWidth,innerHeight],scale:devicePixelRatio};
    })()""") { value -> done(if (value == null || value=="null") null else JSONObject(value)) }
}

// Read existing styles and glyph advances. The detached measurement canvas is
// never inserted, and no script is added to the document payload.
internal fun inspectFonts(document: View, typography: Typography, done: () -> Unit) {
    if (document !is WebView) {
        typography.native(document)
        done()
        return
    }
    document.evaluateJavascript("""(()=>{
        const out=[];
        let budget=8*1024*1024,incomplete=false;
        const walk=doc=>{
          const canvas=doc.createElement('canvas'),ctx=canvas.getContext('2d',{willReadFrequently:true});
          const iter=doc.createTreeWalker(doc.body,NodeFilter.SHOW_TEXT);
          let node;
          while(node=iter.nextNode()){
            const text=node.data.trim().replace(/\s+/g,' '),e=node.parentElement;
            if(!text||!e)continue;
            const r=e.getBoundingClientRect(),s=doc.defaultView.getComputedStyle(e);
            if(!r.width||!r.height||r.right<=0||r.left>=innerWidth||r.bottom<=0||r.top>=innerHeight||
              s.visibility!=='visible'||s.display==='none'||Number(s.opacity)===0)continue;
            const font=s.fontStyle+' '+s.fontWeight+' '+s.fontSize+' '+s.fontFamily;
            ctx.font=font;ctx.direction=s.direction;
            const fontSize=parseFloat(s.fontSize),advance=ctx.measureText(text).width;
            const w=Math.ceil(advance+2*fontSize+4),h=Math.ceil(4*fontSize+4),y=Math.ceil(2*fontSize);
            if(w>4096||h>512||!w||!h||budget<w*h){incomplete=true;continue}
            budget-=w*h;
            canvas.width=w;canvas.height=h;
            ctx.font=font;ctx.direction=s.direction;ctx.textAlign='left';ctx.fillText(text,2,y);
            out.push({text,fontFamily:s.fontFamily,fontWeight:Number(s.fontWeight)||400,fontSize,
              italic:/^(italic|oblique)/.test(s.fontStyle),direction:s.direction,advance,
              faceAvailable:doc.fonts.check(font,text),w,h,y,mask:canvas.toDataURL('image/png').split(',')[1]});
          }
          for(const frame of doc.querySelectorAll('iframe')){
            if(frame.contentDocument?.body)walk(frame.contentDocument);else incomplete=true;
          }
        };
        walk(document);
        return {out,incomplete};
    })()""") { raw ->
        typography.browser(if (raw!=null && raw!="null") JSONObject(raw) else null)
        done()
    }
}
