package dev.domport.performance

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import android.net.LocalServerSocket
import android.net.LocalSocket
import java.io.BufferedReader
import java.util.concurrent.Executors

internal fun record(vararg fields: Pair<String, Any?>) = JSONObject().also { json ->
    fields.forEach { (key, value) -> json.put(key, value ?: JSONObject.NULL) }
}

internal fun now(): Long = System.nanoTime()

internal object Bench {
    init { System.loadLibrary("domport_android") }
    @JvmStatic external fun wire(input: ByteArray): ByteArray?
    @JvmStatic external fun decode(input: ByteArray): ByteArray?

    fun invoke(op: String, vararg args: Pair<String, Any?>): JSONObject {
        val request = record("op" to op, *args)
        val bytes = checkNotNull(wire(request.toString().toByteArray())) { "Scene backend failed at $op" }
        return JSONObject(bytes.decodeToString())
    }
}

// Only the temporary host may request work. The test channel carries no
// signing credentials, private app state, account data or arbitrary commands.
internal class Driver(private val activity: Activity) {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val config = JSONObject(activity.assets.open("control.json").bufferedReader().use { it.readText() })
    val sha: String = config.getString("sha")
    private val server = LocalServerSocket("dpperformance." + sha.take(8) + "." + activity.packageName.substringAfterLast('.'))
    private var channel: LocalSocket? = null
    private lateinit var reader: BufferedReader

    private fun accept(): LocalSocket {
        while (true) {
            val socket = server.accept()
            try {
                socket.soTimeout = 2000
                val token = config.getString("nonce").toByteArray()
                val received = ByteArray(token.size)
                java.io.DataInputStream(socket.inputStream).readFully(received)
                if (java.security.MessageDigest.isEqual(token,received)) {
                    socket.soTimeout = 95000
                    channel = socket
                    reader = socket.inputStream.bufferedReader()
                    return socket
                }
            } catch (_: java.io.IOException) { }
            socket.close()
        }
    }
    val path = File(activity.noBackupFilesDir, "fixture")
    val plan by lazy {
        JSONObject(File(path, "plan.json").readText()).apply {
            check(getString("sha") == sha && getString("platform") == "android")
        }
    }

    var failure: ((String) -> Unit)? = null

    fun enqueue(action: () -> JSONObject, callback: (JSONObject) -> Unit) {
        worker.execute {
            val result = runCatching(action)
            main.post {
                if (!activity.isDestroyed) {
                    result.fold(callback) { error ->
                        failure?.invoke("Scene operation failed (" + error.javaClass.simpleName + ")") ?: throw error
                    }
                }
            }
        }
    }

    fun setup(ready: (Int) -> Unit) = enqueue({
        check(path.mkdir())
        val eligible = Regex("""(plan|views|web|calibration)\.json|ca\.pem|blobs/[0-9a-f]{64}|local/[a-z0-9-]+\.html""")
        for (prefix in listOf("", "blobs", "local")) {
            for (item in activity.assets.list(prefix).orEmpty()) {
                val name = if (prefix == "") item else "$prefix/$item"
                if (!eligible.matches(name)) continue
                val file = File(path, name)
                file.parentFile!!.mkdirs()
                activity.assets.open(name).use { input ->
                    file.outputStream().use { input.copyTo(it) }
                }
            }
        }
        check(plan.optBoolean("calibration") == File(path,"calibration.json").isFile)
        send("ready", record("count" to plan.getJSONArray("trials").length(), "sha" to sha, "emptyRoot" to true))
    }) { ready(it.getInt("position")) }

    fun send(op: String, payload: JSONObject): JSONObject {
        check(Looper.myLooper() != Looper.getMainLooper())
        val request = record("nonce" to config.getString("nonce"), "op" to op, "pid" to Process.myPid(), "data" to payload)
        val socket = channel ?: accept()
        val line = request.toString() + "\n"
        check(line.length < (1 shl 20))
        socket.outputStream.apply { write(line.toByteArray()); flush() }
        return JSONObject(checkNotNull(reader.readLine())).also { check(it.getBoolean("ok")) }
    }

    fun close() {
        channel?.close()
        server.close()
        worker.shutdownNow()
    }
}
