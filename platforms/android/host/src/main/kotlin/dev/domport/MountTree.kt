package dev.domport

/** A transaction overlays just the references touched by its operations.
 * The mounted topology remains unchanged until every operation validates. */
internal class MountTree(val surface: Long, val generation: Long) {
    data class Link(val kind: ViewKind, var parent: Long? = null, val children: MutableList<Long> = mutableListOf())
    private val links = mutableMapOf(1L to Link(ViewKind.BOX))
    var revision = 0L
        private set
    init { require(surface > 0 && generation > 0) }

    inner class Transaction internal constructor(private val batch: Batch, val scale: Float) {
        private val changes = mutableMapOf<Long, Link?>()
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
            if (props.text != null) require(kind == ViewKind.TEXT || kind == ViewKind.EDITOR || kind == ViewKind.BUTTON)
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
                        changes[id] = Link(op.kind)
                    }
                    is Op.Update -> validate(op.props, requireNotNull(read(id)).kind)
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
                    }
                    is Op.Remove -> detach(id)
                    is Op.Destroy -> {
                        val node = requireNotNull(read(id))
                        require(node.parent == null && node.children.isEmpty())
                        changes[id] = null
                    }
                }
            }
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
