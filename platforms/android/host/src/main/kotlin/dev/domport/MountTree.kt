package dev.domport

/** A transaction overlays just the references touched by its operations.
 * The mounted topology remains unchanged until every operation validates. */
internal class MountTree(val surface: Long, val generation: Long) {
    data class Link(val kind: ViewKind, var parent: Long? = null, val children: MutableList<Long> = mutableListOf(),
        var frame: CssFrame = CssFrame(0f, 0f, 0f, 0f))
    private val links = mutableMapOf(1L to Link(ViewKind.BOX))
    var revision = 0L
        private set
    init { require(surface > 0 && generation > 0) }

    /** A fresh owner token prevents delayed native taps reaching a restored page. */
    fun restored(next: Long): MountTree = MountTree(surface, next).also {
        require(next > generation)
        it.links.putAll(links)
        it.revision = revision
    }

    inner class Transaction internal constructor(private val batch: Batch, val scale: Float) {
        private val changes = mutableMapOf<Long, Link?>()
        private val geometry = mutableSetOf<Long>()
        private fun read(id: Long) = if (changes.containsKey(id)) changes[id] else links[id]
        private fun edit(id: Long): Link {
            if (changes.containsKey(id)) return requireNotNull(changes[id])
            val original = requireNotNull(links[id])
            return original.copy(children = original.children.toMutableList()).also { changes[id] = it }
        }
        private fun detach(id: Long) {
            val node = edit(id)
            require(edit(requireNotNull(node.parent)).children.remove(id))
            node.parent = null
        }
        private fun validate(props: Props, kind: ViewKind) {
            props.frame?.let {
                pixel(it.x, scale)
                pixel(it.x + it.width, scale)
                pixel(it.y, scale)
                pixel(it.y + it.height, scale)
            }
            if (props.text != null || props.font != null || props.foreground != null)
                require(kind == ViewKind.TEXT || kind == ViewKind.EDITOR || kind == ViewKind.BUTTON)
            if (props.clipping != null) require(kind == ViewKind.BOX)
            if (props.image != null) require(kind == ViewKind.IMAGE)
        }
        // A valid local position may overflow when nested below a moved
        // parent. Check every affected absolute edge before applying to Views.
        private fun checkGeometry() {
            val origins = mutableMapOf<Long, Pair<Float, Float>>()
            val pending = ArrayDeque(geometry)
            val seen = mutableSetOf<Long>()
            while (pending.isNotEmpty()) {
                val id = pending.removeLast()
                val node = read(id) ?: continue
                if (!seen.add(id)) continue
                val path = ArrayDeque<Long>()
                var cursor: Long? = id
                while (cursor != null && cursor !in origins) {
                    path.addLast(cursor)
                    cursor = requireNotNull(read(cursor)).parent
                }
                var (x, y) = cursor?.let { origins.getValue(it) } ?: (0f to 0f)
                while (path.isNotEmpty()) {
                    val key = path.removeLast()
                    val frame = requireNotNull(read(key)).frame
                    x += frame.x
                    y += frame.y
                    pixel(x, scale)
                    pixel(x + frame.width, scale)
                    pixel(y, scale)
                    pixel(y + frame.height, scale)
                    origins[key] = x to y
                }
                pending.addAll(node.children)
            }
        }
        init {
            require(batch.surface == surface && batch.generation == generation && batch.base == revision)
            require(batch.revision > revision && batch.ops.isNotEmpty())
            require(scale.isFinite() && scale > 0)
            for (op in batch.ops) {
                val id = op.id
                require(id > 1 || (id == 1L && op is Op.Update && op.props.frame == null))
                when (op) {
                    is Op.Create -> {
                        require(id !in links && id !in changes)
                        validate(op.props, op.kind)
                        changes[id] = Link(op.kind).apply { op.props.frame?.let { frame = it } }
                        geometry.add(id)
                    }
                    is Op.Update -> {
                        validate(op.props, requireNotNull(read(id)).kind)
                        op.props.frame?.let {
                            edit(id).frame = it
                            geometry.add(id)
                        }
                    }
                    is Op.Insert -> {
                        if (op.move) detach(id)
                        val node = edit(id)
                        require(node.parent == null)
                        val parent = edit(op.parent)
                        require(parent.kind == ViewKind.BOX || parent.kind == ViewKind.SCROLL)
                        require(parent.kind != ViewKind.SCROLL || parent.children.isEmpty())
                        var ancestor: Long? = op.parent
                        while (ancestor != null) {
                            require(id != ancestor)
                            ancestor = requireNotNull(read(ancestor)).parent
                        }
                        require(op.index in 0..parent.children.size)
                        parent.children.add(op.index, id)
                        node.parent = op.parent
                        geometry.add(id)
                    }
                    is Op.Remove -> detach(id)
                    is Op.Destroy -> {
                        val node = requireNotNull(read(id))
                        require(node.parent == null && node.children.isEmpty())
                        changes[id] = null
                    }
                }
            }
            checkGeometry()
        }
        fun commit() {
            check(batch.base == revision)
            for ((id, link) in changes) {
                if (link == null) links.remove(id) else links[id] = link
            }
            revision = batch.revision
        }
    }
}
