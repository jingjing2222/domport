package dev.domport.example

import android.app.Activity
import android.graphics.Color
import android.os.Bundle
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import dev.domport.DomportView

interface PlaygroundSession {
    val title: String
    fun start()
    fun finish()
}

class MainActivity : Activity() {
    private lateinit var host: DomportView
    private lateinit var session: PlaygroundSession
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
            setBackgroundColor(Color.WHITE)
        }
        val gap = (16 * resources.displayMetrics.density).toInt()
        val heading = TextView(this).apply {
            textSize = 22f
            setTextColor(Color.rgb(22, 28, 46))
            setPadding(gap, gap, gap, gap / 2)
        }
        val status = TextView(this).apply {
            textSize = 15f
            setTextColor(Color.rgb(57, 68, 85))
            setPadding(gap, 0, gap, gap)
        }
        host = DomportView(this)
        session = createSession(this, host, status)
        heading.text = session.title
        root.addView(heading, MATCH_PARENT, WRAP_CONTENT)
        root.addView(status, MATCH_PARENT, WRAP_CONTENT)
        root.addView(host, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        root.addView(Button(this).apply {
            text = "Dispose"
            setOnClickListener { session.finish(); host.dispose(); isEnabled = false }
        }, MATCH_PARENT, WRAP_CONTENT)
        setContentView(root)
        session.start()
    }
    override fun onDestroy() {
        host.dispose()
        super.onDestroy()
    }
}
