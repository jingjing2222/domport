package dev.domport.example

import android.content.ComponentCallbacks2
import dev.domport.DomportView
import dev.domport.NativeRuntime
import dev.domport.rn.DomportServices
import dev.domport.rn.RegisteredApps
import java.io.File
import java.security.SecureRandom
import org.json.JSONObject

/** Compiled only into a fresh emulator package. No native secret is bundled. */
class ActivationApplication : DomportApplication() {
    private var catalog: RegisteredApps? = null

    private fun registration(): ByteArray {
        val root = noBackupFilesDir
        val file = File(root, "bundled.dpk")
        if (!file.exists()) assets.open("bundled.dpk").use { bytes ->
            file.outputStream().use { bytes.copyTo(it) }
        }
        val secret = File(root, "local.key")
        if (!secret.exists()) secret.writeBytes(ByteArray(32).also { SecureRandom().nextBytes(it) })
        val config = JSONObject(assets.open("registration.json").bufferedReader().use { it.readText() })
        config.put("directory", File(root, "catalog").absolutePath)
        config.put("bundledPath", file.absolutePath)
        config.put("localKey", secret.readBytes().joinToString("") { "%02x".format(it) })
        return config.toString().encodeToByteArray()
    }

    override fun services(defaults: DomportServices): DomportServices {
        val registered = RegisteredApps(defaults, "catalog", "stable", config = ::registration)
        catalog = registered
        registered.didPresent = { view, runtime, frame -> snapshot(view, runtime, frame.generation) }
        return registered
    }

    private fun snapshot(view: DomportView, runtime: NativeRuntime, generation: Long) {
        if (view.generation != generation || !view.isAttachedToWindow) return
        runtime.readLaunchLog("catalog") { bytes ->
            if (view.generation != generation || !view.isAttachedToWindow) return@readLaunchLog
            val value = JSONObject(requireNotNull(bytes).decodeToString())
            val ready = when (generation) {
                1L -> value.optInt("staged") == 2
                2L -> value.optInt("stable") == 2
                else -> error("Unexpected reload")
            }
            if (ready) {
                val row = JSONObject().put("generation", generation).put("timeNs", System.nanoTime().toString())
                    .put("process", android.os.Process.myPid()).put("snapshot", value)
                File(filesDir, "launches.jsonl").appendText(row.toString() + "\n")
            } else view.postDelayed({ snapshot(view, runtime, generation) }, 80)
        }
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) catalog?.documentDidEnterBackground()
    }
}
