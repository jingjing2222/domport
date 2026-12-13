package dev.domport.example

import android.app.Activity
import android.widget.TextView
import dev.domport.*

fun createSession(activity: Activity, host: DomportView, status: TextView): PlaygroundSession =
    object : PlaygroundSession {
        override val title = "Domport"
        private val runtime = NativeRuntime()
        private val remote = RemoteControl(host,runtime,"native")
        override fun start() {
            host.attach(runtime)
            remote.listen()
        }
        override fun finish() = remote.stop()
    }
