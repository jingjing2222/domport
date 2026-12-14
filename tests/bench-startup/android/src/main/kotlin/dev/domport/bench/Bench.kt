package dev.domport.bench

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

    fun invoke(op: String, vararg args: Pair<String, Any?>): JSONObject {
        val request = record("op" to op, *args)
        val bytes = checkNotNull(wire(request.toString().toByteArray())) { "Startup backend failed at $op" }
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
    private val server = LocalServerSocket("dpbench." + sha.take(8) + "." + activity.packageName.substringAfterLast('.'))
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
                    socket.soTimeout = 30000
                    channel = socket
                    reader = socket.inputStream.bufferedReader()
                    return socket
                }
            } catch (_: java.io.IOException) { }
            socket.close()
        }
    }
    val path = File(activity.noBackupFilesDir, "fixture")
    val trials: JSONArray by lazy {
        JSONObject(File(path, "plan.json").readText()).apply {
            check(getString("sha") == sha && getString("platform") == "android")
        }.getJSONArray("trials")
    }

    fun enqueue(action: () -> JSONObject, callback: (JSONObject) -> Unit) {
        worker.execute {
            val result = action()
            main.post { if (!activity.isDestroyed) callback(result) }
        }
    }

    fun setup(ready: (Int) -> Unit) = enqueue({
        check(path.mkdir())
        for (file in activity.assets.list("").orEmpty()) {
            if (!file.matches(Regex("""(plan|server|config)\.json|v[1-4]\.dpk|card[1-4]\.html|stable\.dpc"""))) continue
            activity.assets.open(file).use { input ->
                File(path, file).outputStream().use { input.copyTo(it) }
            }
        }
        val start = Bench.invoke("init", "assets" to path.absolutePath)
        check(start.getString("origin").startsWith("https://127.0.0.1:"))
        send("ready", record("count" to trials.length(), "sha" to sha, "emptyRoot" to true))
    }) { ready(it.getInt("index")) }

    // Both operations run on the same FIFO worker. A fast input response
    // can reach the UI before the host acknowledgement returns to the app.
    private var tapIndex: Int? = null

    fun tap(action: JSONObject): JSONObject {
        check(tapIndex == null)
        val reply = send("tap",action)
        val acknowledged = reply.opt("tapIndex")
        check(acknowledged is Int && acknowledged == action.getInt("index"))
        tapIndex = acknowledged
        return reply
    }

    fun submit(row: JSONObject): JSONObject {
        row.getJSONObject("tap").put("ackIndex",tapIndex ?: JSONObject.NULL)
        return send("row",row)
    }

    fun send(op: String, payload: JSONObject): JSONObject {
        check(Looper.myLooper() != Looper.getMainLooper())
        val request = record("nonce" to config.getString("nonce"), "op" to op, "pid" to Process.myPid(), "data" to payload)
        val socket = channel ?: accept()
        val line = request.toString() + "\n"
        check(line.length < 262144)
        socket.outputStream.apply { write(line.toByteArray()); flush() }
        val reply = checkNotNull(reader.readLine())
        return JSONObject(reply).also { check(it.getBoolean("ok")) }
    }

    fun close() {
        channel?.close()
        server.close()
        worker.shutdownNow()
    }
}
