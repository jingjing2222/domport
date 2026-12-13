package dev.domport

import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

private const val OK = 0
private const val EMPTY = 1
private const val STALE = -3
private const val FAILED = -9
private const val SCRIPT = 1
private const val HTML = 2

/** Delivered on the main thread. The clock is sampled on the originating thread. */
data class RuntimeObservation(val type: String, val generation: Long,
    val monotonicNs: Long, val values: Map<String, Any>)

/** One Looper per surface. A pool, even a serial pool, would invalidate
 * the Rust thread-local handle. Neither Looper waits for the other. */
class NativeRuntime(
    val id: Long = nextId.getAndIncrement(),
    private val observe: ((RuntimeObservation) -> Unit)? = null,
) : DomportRuntime {
    private companion object { val nextId = AtomicLong(1) }
    private val main = Handler(Looper.getMainLooper())
    private lateinit var document: DocumentQueue
    private var view = WeakReference<DomportView>(null)
    private val stopped = AtomicBoolean(false)
    private val active = AtomicLong(0)
    private val presentation = BodyPresentation()
    private var apps: AppRegistration? = null
    var onNavigation: ((DomportNavigation) -> Unit)? = null
    // Main thread, including completions delivered by arbitrary provider threads.
    private var extensions: DomportExtensions? = null
    private val pending = mutableMapOf<Long, ExtensionTicket>()
    private val accessByOperation = mutableMapOf<ExtensionOperation, ExtensionAccess>()
    private val revoked = mutableMapOf<ExtensionOperation, Long>()
    // Remaining state belongs exclusively to the document Looper.
    private var trusted = false
    private var framework = false
    private val principals = mutableMapOf<String, TrustedExtensionHost>()
    private val retired = mutableMapOf<ExtensionOperation, Long>()
    private var handle = 0L
    private var remote: RemoteNavigation? = null
    private lateinit var remoteDirectory: java.io.File
    private var widthSequence = 0L
    private var batchEpoch = 0L
    private var pendingMount = false
    // The main looper owns the slots. Only the one queued command takes
    // ownership of a packet, so no UI call waits for the document looper.
    private var moveSlot: AtomicReference<NativePointer?>? = null
    private var positionSlot: AtomicReference<NativePosition?>? = null
    private val deferred = ArrayDeque<() -> Unit>()

    private fun checkMain() = check(Looper.myLooper() == Looper.getMainLooper())
    override fun attach(host: DomportView, extensions: DomportExtensions?) {
        checkMain()
        check(!stopped.get() && !::document.isInitialized && id > 0)
        view = WeakReference(host)
        remoteDirectory = java.io.File(host.context.applicationContext.noBackupFilesDir, "Domport/Remote")
        this.extensions = extensions
        document = DocumentQueue("Domport-document-" + id)
    }

    private fun report(type: String, generation: Long, vararg values: Pair<String, Any>) {
        val listener = observe ?: return
        val event = RuntimeObservation(type, generation, System.nanoTime(), mapOf(*values))
        main.post {
            if (type == "closed" || (!stopped.get() && generation == active.get())) listener(event)
        }
    }

    private fun error(status: Int, op: String, generation: Long = active.get()) {
        main.post {
            if (!stopped.get() && generation == active.get()) {
                view.get()?.onError?.invoke(HostFailure(generation, "domport." + op + "." + status))
            }
        }
    }

    private fun schedule(action: () -> Unit) {
        if (stopped.get()) return
        check(::document.isInitialized) { "Attach the runtime before use" }
        document.post {
            if (!stopped.get()) {
                try { action() }
                catch (_: LinkageError) { error(FAILED, "link") }
                catch (_: RuntimeException) { error(FAILED, "document") }
            }
        }
    }
    private fun whenReady(action: () -> Unit) = schedule {
        if (handle == 0L) deferred.addLast(action) else action()
    }

    fun observeStartup(observer: DomportLaunchObserver?) = whenReady {
        val status = RecoveryNative.observe(handle, observer?.let(::MarkerSink))
        if (status != OK) error(status, "recoveryObserver")
    }

    /** Only for a native diagnostic matching the exact launch attempt. */
    fun confirmStartupCrash(appId: String, ticket: String) = whenReady {
        val status = RecoveryNative.crash(handle, appId.encodeToByteArray(), ticket.encodeToByteArray())
        if (status != OK) error(status, "recoveryCrash")
    }

    fun documentDidEnterBackground() {
        val generation = active.get()
        whenReady {
            val status = RecoveryNative.background(handle, generation)
            if (status < 0) error(status, "recoveryBackground", generation)
        }
    }

    fun readLaunchLog(appId: String, completion: (ByteArray?) -> Unit) = whenReady {
        val log = RecoveryNative.history(handle, appId.encodeToByteArray())
        main.post { if (!stopped.get()) completion(log) }
    }

    override fun resize(viewport: HostViewport) = schedule {
        if (handle == 0L) {
            val value = SurfaceNative.create(id, viewport.width, viewport.height, viewport.scale)
            if (value <= 0) { error(value.toInt(), "create"); return@schedule }
            handle = value
            while (deferred.isNotEmpty() && !stopped.get()) deferred.removeFirst()()
        } else {
            val status = SurfaceNative.resize(handle, viewport.width, viewport.height, viewport.scale)
            if (status != OK) error(status, "resize") else if (active.get() > 0) flush()
        }
    }

    private fun navigation(): RemoteNavigation = remote ?: RemoteNavigation(
        handle, stopped::get, ::acceptNavigation, { status -> error(status, "navigation") },
        { if (active.get() > 0) afterTurn() },
    ).also { remote = it }

    /** Host-owned profile. Custom roots are only admitted in opt-in test builds. */
    fun configureRemote(directory: String, account: String, testRootPEM: ByteArray? = null,
                        scripting: Boolean = true) {
        checkMain()
        val copied = testRootPEM?.copyOf()
        whenReady { navigation().configure(directory, account, copied, scripting) }
    }

    /** Register only native configuration acquired independently of page or RN JS. */
    fun registerApp(configJSON: ByteArray) {
        checkMain()
        check(!stopped.get())
        val catalog = apps ?: AppRegistration(checkNotNull(view.get())) { generation ->
            schedule {
                val status = AppNative.background(handle, generation)
                if (status < 0 && status != STALE) error(status, "background", generation)
            }
        }.also { apps = it }
        val data = configJSON.copyOf()
        val principal = try { catalog.register(data) } catch (error: Exception) {
            data.fill(0)
            throw IllegalArgumentException("Invalid native registration", error)
        }
        whenReady {
            val status = try { AppNative.command(handle, false, data) } finally { data.fill(0) }
            if (status != OK) {
                main.post { apps?.failed(principal.app) }
                error(status, "registerApp")
            } else principals[principal.app] = principal
        }
    }

    private fun presented(host: DomportView, frame: HostEvent) {
        if (stopped.get() || active.get() != frame.generation || host.generation != frame.generation) return
        if (apps != null) schedule {
            if (active.get() != frame.generation) return@schedule
            val status = AppNative.presented(handle, frame.generation, frame.revision, frame.monotonicNs)
            if (status < 0 && status != STALE) error(status, "presented", frame.generation)
        }
        try { host.contentPresented(frame) }
        catch (_: RuntimeException) { error(FAILED, "observer", frame.generation) }
    }

    private fun acceptNavigation(event: DomportNavigation) {
        if (event.kind == DomportNavigation.Kind.COMMIT) {
            if (event.generation <= active.get()) return
            // A matching URL or even an earlier open is insufficient. Only
            // this committed VM can supply the registered extension principal.
            val status = intArrayOf(EMPTY)
            val bytes = if (principals.isEmpty()) null else AppNative.owner(handle, event.generation, status)
            val principal = if (status[0] == OK && bytes != null)
                principals[bytes.decodeToString()] else null
            committed(event.generation, HTML, principal, fromRemote = true, park = event.park, restore = event.restore)
            if (status[0] != EMPTY && principal == null) {
                error(if (status[0] == OK) FAILED else status[0], "appExtensionOwner", event.generation)
            }
        }
        main.post {
            if (!stopped.get() && (event.kind == DomportNavigation.Kind.START ||
                    event.kind == DomportNavigation.Kind.DOWNLOADING ||
                    event.generation == 0L || (active.get() == event.generation &&
                    view.get()?.generation == event.generation))) {
                onNavigation?.invoke(event)
            }
        }
    }

    override fun enqueue(request: HostRequest) {
        when (request) {
            is HostRequest.Load -> load(HTML, request.document.content(), request.document.baseURL.toASCIIString())
            is HostRequest.Navigate, HostRequest.Back, HostRequest.Forward,
            HostRequest.Retry, HostRequest.Cancel ->
                whenReady { navigation().navigate(request) { remoteDirectory.absolutePath } }
            is HostRequest.Open -> {
                checkMain()
                require(apps?.accepts(request.appId) == true) { "Unknown native app" }
                whenReady {
                    val status = AppNative.command(handle, true, request.appId.encodeToByteArray())
                    if (status == OK) navigation().startedApp() else error(status, "open")
                }
            }
        }
    }

    /** Isolated fixture entry. Production hosts use load(document) for local
     * HTML and never evaluate a URL response as a trusted test script. */
    fun loadScriptForTesting(bytes: ByteArray) = load(SCRIPT, bytes.copyOf(), "fixture.js")

    // The test APK adds the SDK entry and JNI symbols. No external API
    // exposes the document handle or a callback on the document thread.
    @JvmSynthetic internal fun loadFixture(bytes: ByteArray) {
        val source = bytes.copyOf()
        whenReady {
            val generation = SurfaceNative.frameworkLoad(handle, source)
            committed(generation, HTML, null)
            if (generation > 0) framework = true
        }
    }

    @JvmSynthetic internal fun inspectFixture(generation: Long, editor: String) = whenReady {
        if (!framework || active.get() != generation) return@whenReady
        val result = SurfaceNative.frameworkInspect(handle, generation, editor.toByteArray())
        if (result == null) error(FAILED, "frameworkInspect")
        else if (editor.isEmpty()) report("framework", generation,
            "snapshot" to result.toString(Charsets.UTF_8), "stackSize" to SurfaceNative.frameworkStack())
        else afterTurn()
    }

    private fun load(kind: Int, bytes: ByteArray, url: String) = whenReady {
        val generation = SurfaceNative.load(handle, kind, bytes, url.toByteArray(Charsets.UTF_8))
        committed(generation, kind, null)
    }

    private fun committed(generation: Long, kind: Int, host: TrustedExtensionHost?, fromRemote: Boolean = false,
                          park: Long = 0, restore: Long = 0) {
        if (generation <= 0) {
            // Failed candidates preserve the current document and provider.
            error(generation.toInt(), "load")
            return
        }
        if (!fromRemote) remote?.replaced()
        active.set(generation)
        framework = false
        pendingMount = false
        val inputStatus = ScrollNative.enable(handle, generation)
        if (inputStatus != OK) { error(inputStatus, "nativeScroll"); return }
        trusted = host != null
        retired.clear()
        widthSequence = 0
        main.post {
            if (stopped.get()) return@post
            // The document thread can commit B and return to A before this
            // Looper runs. Apply every structural transition in order so B
            // parks the very hierarchy that the next callback will restore.
            // Only the current generation may expose grants or presentation.
            pending.clear()
            revoked.clear()
            accessByOperation.clear()
            view.get()?.let { document ->
                document.commitGeneration(id, generation, park, restore)
                if (stopped.get() || active.get() != generation) return@post
                host?.registrations?.forEach { accessByOperation[it.operation] = it.access }
                if (restore != 0L) {
                    presentation.schedule(document, HostEvent(id, generation, document.revision, System.nanoTime())) { frame ->
                        presented(document, frame)
                    }
                }
            }
        }
        report("loaded", generation, "kind" to kind, "documentThread" to android.os.Process.myTid())
        if (!fromRemote) afterTurn()
    }

    /**
     * Only for an isolated, locally bundled application. Never call this
     * method with a response body, an intent payload or values from a page.
     */
    fun loadTrustedExtensionScript(bytes: ByteArray, manifest: ByteArray, host: TrustedExtensionHost) {
        checkMain()
        require(host.registrations.isEmpty() || extensions != null)
        val source = bytes.copyOf()
        val requirements = manifest.copyOf()
        val methods = host.encode()
        whenReady {
            val generation = SurfaceNative.loadTrusted(handle, source, requirements, host.app.toByteArray(),
                host.origin.toByteArray(), host.account.toByteArray(), host.allowTestProbes, methods)
            committed(generation, SCRIPT, host)
        }
    }

    /** Deny at the UI boundary immediately, including work that was enqueued
     * before revocation but has not reached its provider yet. */
    fun changeAccess(generation: Long, operation: ExtensionOperation, access: ExtensionAccess) {
        checkMain()
        if (stopped.get() || active.get() != generation || view.get()?.generation != generation ||
            !accessByOperation.containsKey(operation)) return
        accessByOperation[operation] = access
        if (access != ExtensionAccess.ALLOWED) {
            revoked[operation] = (revoked[operation] ?: 0L) + 1
        }
        val epoch = revoked[operation] ?: 0L
        schedule {
            if (active.get() != generation || !trusted) return@schedule
            val status = SurfaceNative.access(handle, generation, operation.wire, access.wire)
            if (status == OK) {
                retired[operation] = epoch
                afterTurn()
            } else error(status, "extensionAccess", generation)
        }
        // Enqueue revocation before calling potentially reentrant providers.
        if (access != ExtensionAccess.ALLOWED) {
            pending.values.filter { it.operation == operation }.forEach { ticket ->
                pending.remove(ticket.request)
                try { extensions?.cancel(generation, ticket.request) }
                catch (_: RuntimeException) { error(FAILED, "extensionCancel", generation) }
            }
        }
    }

    private fun drainExtensions(generation: Long) {
        while (!stopped.get() && trusted) {
            val fields = LongArray(5)
            when (val status = SurfaceNative.next(handle, generation, fields)) {
                EMPTY -> return
                OK -> {
                    check(fields[0] == id && fields[1] == generation)
                    val ticket = ExtensionTicket(fields)
                    report("extension-request", generation, "request" to ticket.request,
                        "operation" to ticket.operation.wire)
                    val epoch = retired[ticket.operation] ?: 0L
                    main.post {
                        if (epoch == (revoked[ticket.operation] ?: 0L)) dispatch(ticket)
                    }
                }
                else -> { error(status, "extensionNext", generation); return }
            }
        }
    }

    private fun dispatch(ticket: ExtensionTicket) {
        val generation = ticket.generation
        if (stopped.get() || generation != active.get() || view.get()?.generation != generation) return
        val provider = extensions
        pending[ticket.request] = ticket
        fun complete(result: ExtensionResponse) {
            val (code, payload) = result.encode()
            main.post {
                if (stopped.get() || active.get() != generation || pending[ticket.request] !== ticket) return@post
                pending.remove(ticket.request)
                schedule {
                    if (active.get() != generation || !trusted) return@schedule
                    val status = SurfaceNative.complete(handle, ticket.fields, code, payload)
                    // A revocation can settle the promise before a provider replies.
                    if (status == STALE) return@schedule
                    if (status != OK) { error(status, "extensionComplete", generation); return@schedule }
                    report("extension-complete", generation, "request" to ticket.request,
                        "operation" to ticket.operation.wire, "result" to code)
                    afterTurn()
                }
            }
        }
        try {
            when (accessByOperation[ticket.operation]) {
                null -> complete(ExtensionResponse.Unsupported)
                ExtensionAccess.POLICY_DENIED -> complete(ExtensionResponse.PolicyDenied)
                ExtensionAccess.PERMISSION_DENIED -> complete(ExtensionResponse.PermissionDenied)
                ExtensionAccess.ALLOWED -> if (provider == null) complete(ExtensionResponse.Unsupported)
                    else provider.submit(ticket.external(), ::complete)
            }
        } catch (_: RuntimeException) { complete(ExtensionResponse.Failed("domport.native_call")) }
    }

    private val editorPublication = EditorPublication()

    // Queue behind the native edits, then behind their main-looper plan
    // installations. The original target is checked again before dispatch.
    internal fun afterEditorPublication(generation: Long, action: () -> Unit) {
        editorPublication.afterEdits({ ready ->
            whenReady {
                if (!pendingMount && generation == active.get()) main.post {
                    if (!stopped.get() && generation == active.get()) ready()
                }
            }
        }, action)
    }

    internal fun accessibility(request: AccessibilityRequest) {
        positionSlot = null
        moveSlot = null
        whenReady {
            val status = AccessibilityNative.action(handle, request.surface, request.generation,
                request.revision, request.sequence, request.node, request.time, request.action)
            if (status == OK) afterTurn() else if (status != STALE) error(status, "accessibilityAction")
        }
    }

    private fun accessibilityPlan(generation: Long) {
        val status = intArrayOf(FAILED)
        val bytes = AccessibilityNative.plan(handle, generation, status)
        if (status[0] == EMPTY) return
        if (status[0] != OK || bytes == null) { error(status[0], "accessibilityPlan"); return }
        val plan = AccessibilityPlan.decode(bytes)
        main.post {
            if (stopped.get() || generation != active.get()) return@post
            try { view.get()?.installAccessibility(plan) }
            catch (_: RuntimeException) { error(FAILED, "accessibility", generation) }
        }
    }

    internal fun edit(sample: NativeEdit) {
        editorPublication.edited()
        positionSlot = null
        moveSlot = null
        whenReady {
            val hit = sample.hit
            val text = sample.text
            val status = EditorNative.edit(handle, hit.surfaceId, hit.generation, hit.revision, hit.viewId,
                hit.monotonicNs, sample.sequence, sample.basedOn, sample.intent.code, text.start,
                text.end, text.backward, text.markedStart, text.markedEnd, text.value.encodeToByteArray())
            if (status == OK) afterTurn() else if (status != STALE) error(status, "edit")
        }
    }

    private fun editorPlan(generation: Long) {
        val status = intArrayOf(FAILED)
        val bytes = EditorNative.plan(handle, generation, status)
        if (status[0] == EMPTY) return
        if (status[0] != OK || bytes == null) { error(status[0], "editorPlan"); return }
        val plan = EditorPlan.decode(bytes)
        main.post {
            if (stopped.get() || generation != active.get()) return@post
            try { view.get()?.installEditors(plan) }
            catch (_: RuntimeException) { error(FAILED, "editors", generation) }
        }
    }

    internal fun pointer(sample: NativePointer) {
        positionSlot = null
        val prior = moveSlot
        val previous = prior?.get()
        if (sample.phase == 2 && previous != null && previous.pointer == sample.pointer &&
            previous.hit.generation == sample.hit.generation && previous.hit.revision == sample.hit.revision &&
            prior.compareAndSet(previous, sample)) return
        val slot = AtomicReference<NativePointer?>(sample)
        moveSlot = if (sample.phase == 2) slot else null
        // Read the host's opt-in on the UI thread. General runtime traces
        // have no additional event and pay no per-input clock overhead.
        val timeDown = sample.phase == 1 && observe != null && view.get()?.onScrollObservation != null
        whenReady {
            val next = slot.getAndSet(null) ?: return@whenReady
            val tap = next.hit
            // A measurement host can correlate a synchronous down handler
            // with native scroll frames. Production surfaces read no clocks.
            val begin = if (timeDown) System.nanoTime() else null
            val status = ScrollNative.pointer(handle, tap.surfaceId, tap.generation, tap.revision, tap.viewId,
                tap.x, tap.y, tap.monotonicNs, next.pointer, next.phase, next.device, next.buttons,
                next.pressure, next.width, next.height)
            if (begin != null && status == OK) {
                val end = System.nanoTime()
                report("pointer-down", tap.generation, "startNs" to begin, "durationNs" to end - begin)
            }
            if (status == OK) afterTurn() else if (status != STALE) error(status, "pointer")
        }
    }

    internal fun position(sample: NativePosition) {
        moveSlot = null
        val prior = positionSlot
        val previous = prior?.get()
        if (!sample.finished && previous != null && previous.position.viewId == sample.position.viewId &&
            previous.position.generation == sample.position.generation &&
            previous.position.revision == sample.position.revision && prior.compareAndSet(previous, sample)) return
        val slot = AtomicReference<NativePosition?>(sample)
        positionSlot = if (sample.finished) null else slot
        whenReady {
            val next = slot.getAndSet(null) ?: return@whenReady
            val tap = next.position
            val start = System.nanoTime()
            val status = ScrollNative.position(handle, tap.surfaceId, tap.generation, tap.revision, tap.viewId,
                tap.x, tap.y, tap.monotonicNs, next.sequence, next.finished)
            val duration = System.nanoTime() - start
            if (status == STALE) return@whenReady
            if (status != OK) { error(status, "scroll"); return@whenReady }
            main.post {
                if (!stopped.get() && active.get() == tap.generation) {
                    view.get()?.onScrollObservation?.invoke(ScrollObservation(
                        if (next.finished) "processedEnd" else "processed", tap.viewId,
                        next.sequence, start, duration, tap.x, tap.y))
                }
            }
            afterTurn()
        }
    }

    private fun inputPlan(generation: Long) {
        val status = intArrayOf(FAILED)
        val bytes = ScrollNative.plan(handle, generation, status)
        if (status[0] == EMPTY) return
        if (status[0] != OK || bytes == null) { error(status[0], "inputPlan"); return }
        val plan = InputPlan.decode(bytes)
        main.post {
            if (stopped.get() || generation != active.get()) return@post
            try { view.get()?.installInput(plan) }
            catch (_: RuntimeException) { error(FAILED, "input", generation) }
        }
    }

    override fun click(tap: NativeTap) = whenReady {
        val status = SurfaceNative.click(handle, tap.surfaceId, tap.generation, tap.revision,
            tap.viewId, tap.x, tap.y, tap.monotonicNs)
        when (status) {
            OK -> {
                if (framework) report("delivery", tap.generation, "ns" to tap.monotonicNs.toString(),
                    "id" to tap.viewId, "revision" to tap.revision, "x" to tap.x, "y" to tap.y)
                if (remote?.pollAfterInput() != true) afterTurn()
            }
            STALE -> report("stale-input", active.get(), "oldGeneration" to tap.generation,
                "oldRevision" to tap.revision, "status" to status)
            else -> error(status, "click")
        }
    }

    private fun afterTurn() {
        val generation = active.get()
        if (trusted) drainExtensions(generation)
        if (observe != null) {
            val read = LongArray(3)
            when (val status = SurfaceNative.width(handle, generation, read)) {
                OK -> if (read[1] > widthSequence) {
                    widthSequence = read[1]
                    report("width-read", generation, "node" to read[0], "read" to read[1],
                        "width" to read[2], "synchronous" to true)
                }
                EMPTY -> Unit
                else -> error(status, "observation")
            }
        }
        flush()
    }

    // Choreographer runs before traversal. The posted message runs after it.
    // A newer batch, navigation or disposal invalidates the observation.
    private fun confirmIdle(generation: Long, revision: Long, epoch: Long) {
        if (observe == null) return
        main.post {
            if (stopped.get() || active.get() != generation) return@post
            Choreographer.getInstance().postFrameCallback { frame ->
                main.post afterTraversal@{
                    val host = view.get() ?: return@afterTraversal
                    if (host.generation != generation || host.revision != revision ||
                        !host.isAttachedToWindow || stopped.get()) return@afterTraversal
                    schedule {
                        if (active.get() == generation && epoch == batchEpoch) {
                            if (!flush()) report("idle", generation, "batches" to 0,
                                "revision" to revision, "frameNs" to frame.toString())
                        }
                    }
                }
            }
        }
    }

    /** Returns false only for an observed DP_EMPTY result. */
    private fun flush(): Boolean {
        if (stopped.get()) return true
        val generation = active.get()
        val output = longArrayOf(FAILED.toLong(), 0)
        val bytes = SurfaceNative.flush(handle, output)
        when (val status = output[0].toInt()) {
            EMPTY -> {
                if (!pendingMount && generation > 0) {
                    inputPlan(generation)
                    editorPlan(generation)
                    accessibilityPlan(generation)
                }
                return false
            }
            OK -> check(bytes != null && bytes.isDirect && output[1] != 0L)
            else -> { error(status, "flush"); return true }
        }
        val token = output[1]
        val epoch = ++batchEpoch
        val length = bytes.capacity()
        var base = 0L
        val released: Int
        val prepared = try {
            val batch = Dpm1.decode(bytes, layout = true, fonts = true, clipping = true,
                foreground = true, typography = true, language = true)
            base = batch.base
            require(batch.generation == generation && batch.surface == id)
            val images = batch.prepareImages { key -> SurfaceNative.image(handle, generation, key) }
            batch to images
        } catch (_: RuntimeException) {
            SurfaceNative.ack(handle, generation, base, false)
            error(FAILED, "layout", generation)
            return true
        } catch (_: OutOfMemoryError) {
            SurfaceNative.ack(handle, generation, base, false)
            error(FAILED, "image-memory", generation)
            return true
        } finally {
            // The batch and bitmaps own all data. A dropped UI callback
            // or a failed image decode must never retain the native lease.
            released = SurfaceNative.release(token)
            if (released != OK) error(released, "release", generation)
        }
        pendingMount = true
        val posted = main.post {
            val host = view.get()
            var applied: HostEvent? = null
            var revision = 0L
            try {
                if (!stopped.get() && host != null && active.get() == generation &&
                    host.generation == generation && host.surfaceId == id) {
                    revision = host.revision
                    applied = host.applyBatch(prepared.first, prepared.second)
                }
            } catch (_: RuntimeException) {
                // Observers run after MountTree.commit(). A listener failure
                // cannot roll back the native revision already on screen.
                if (host != null && host.surfaceId == id && host.generation == generation &&
                    host.revision > revision) {
                    applied = HostEvent(id, generation, host.revision, System.nanoTime())
                    error(FAILED, "observer", generation)
                } else error(FAILED, "mount", generation)
            } finally {
                val mounted = applied
                if (mounted != null && host != null && !stopped.get()) {
                    presentation.schedule(host, mounted) { frame ->
                        presented(host, frame)
                    }
                }
                schedule {
                    if (active.get() != generation) return@schedule
                    pendingMount = false
                    val status = SurfaceNative.ack(handle, generation, mounted?.revision ?: revision, mounted != null)
                    if (status != OK) error(status, "ack", generation)
                    else if (mounted != null) {
                        report("ack", generation, "revision" to mounted.revision,
                            "bytes" to length, "released" to (released == OK))
                        if (!flush()) confirmIdle(generation, mounted.revision, epoch)
                    }
                }
            }
        }
        if (!posted) {
            pendingMount = false
            SurfaceNative.ack(handle, generation, base, false)
            error(FAILED, "ui", generation)
        }
        return true
    }

    override fun dispose() {
        checkMain()
        if (!stopped.compareAndSet(false, true)) return
        presentation.stop()
        apps?.dispose()
        apps = null
        onNavigation = null
        view.clear()
        pending.clear()
        revoked.clear()
        accessByOperation.clear()
        extensions = null
        if (!::document.isInitialized) return
        document.post {
            remote?.replaced()
            remote = null
            deferred.clear()
            val status = if (handle == 0L) OK else SurfaceNative.close(handle)
            handle = 0
            report("closed", active.getAndSet(0), "status" to status)
            checkNotNull(Looper.myLooper()).quitSafely()
        }
    }
}
