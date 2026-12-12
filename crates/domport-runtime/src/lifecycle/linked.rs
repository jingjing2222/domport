//! Same-origin child documents stay in their own VM and arena. A caller
//! holds only the owning window's generation and the node's stable ID.
//! Check both policies and the live frame edge before every operation.
use super::*;
use crate::policy::Realm as Authority;
use domport_core::dom::MutationKind;
use serde_json::{Value as Json, json};

impl Endpoint {
    fn linked(self: &Rc<Self>, key: i64) -> PortResult<(Rc<Self>, NodeId)> {
        let peer = self.peer(key).ok_or(PortError::Stale)?;
        let (parent, child) = if key > 0 {
            (self, &peer)
        } else {
            (&peer, self)
        };
        parent.policy.require_live()?;
        child.policy.require_live()?;
        let origin = parent.policy.principal();
        let sub = child.policy.principal();
        if parent.policy.realm() != Authority::Web
            || child.policy.realm() != Authority::Child
            || origin.app.is_some()
            || sub.app.is_some()
            || origin.account != sub.account
            || origin.origin == "null"
            || origin.origin != sub.origin
        {
            return Err(PortError::Denied);
        }
        let frame = child.parent.as_ref().ok_or(PortError::Stale)?.0;
        if !parent
            .peer(frame as i64)
            .is_some_and(|p| Rc::ptr_eq(&p, child))
            || !parent
                .vm
                .borrow()
                .upgrade()
                .ok_or(PortError::Closed)?
                .with_document(|d| d.is_connected(frame))?
        {
            return Err(PortError::Stale);
        }
        Ok((peer, frame))
    }
    fn read(
        self: &Rc<Self>,
        key: i64,
        generation: Generation,
        node: NodeId,
        op: &str,
        arg: &str,
    ) -> PortResult<Json> {
        let (peer, frame) = self.linked(key)?;
        let current = peer.policy.id().generation;
        if generation != current && op != "owner" {
            return Err(PortError::Stale);
        }
        let vm = peer.vm.borrow().upgrade().ok_or(PortError::Closed)?;
        if op == "stop" && key > 0 {
            peer.stopped.set(true);
            return Ok(Json::Null);
        }
        if matches!(op, "get" | "call") {
            // No VM lock is held for a DOM read. Explicit property and
            // method calls enter the peer normally and reject reentrancy.
            let source = if key < 0 { frame as i64 } else { -1 };
            let packet = vm.turn(|ctx| {
                web::call::<String>(
                    ctx,
                    "windowProperty",
                    (source, self.policy.id().generation, op, arg),
                )
            })?;
            return serde_json::from_str(&packet).map_err(|_| PortError::Invalid);
        }
        vm.with_document(|doc| {
            let result = match op {
                "owner" => json!([current, doc.document_node(), &*peer.url.borrow()]),
                "kind" => match &doc.node_ref(node)?.kind {
                    NodeKind::Element(tag) => json!([1, tag]),
                    NodeKind::Document => json!([9, "#document"]),
                    NodeKind::Text(_) => json!([3, "#text"]),
                    NodeKind::Comment(_) => json!([8, "#comment"]),
                    NodeKind::Fragment => json!([11, "#document-fragment"]),
                },
                "body" => json!(doc.body().ok()),
                "documentElement" => json!(doc.document_element()?),
                "head" => json!(doc.query_selector(node, "head")?),
                "parentNode" => json!(doc.parent(node)?),
                "firstChild" => json!(doc.first_child(node)?),
                "lastChild" => json!(doc.last_child(node)?),
                "previousSibling" => json!(doc.previous_sibling(node)?),
                "nextSibling" => json!(doc.next_sibling(node)?),
                "textContent" => json!(doc.text_content(node)?),
                "childNodes" => json!(doc.children(node)?),
                "content" => json!(doc.template_contents(node)?),
                "querySelector" => json!(doc.query_selector(node, arg)?),
                "querySelectorAll" => json!(doc.query_selector_all(node, arg)?),
                "getElementById" => json!(doc.get_element_by_id(arg)?),
                "getAttribute" => json!(doc.attribute(node, arg)?),
                "isConnected" => json!(doc.is_connected(node)?),
                "version" => json!(doc.mutation_version()),
                "changes" => changes(doc, node, arg)?,
                _ => return Err(PortError::Unsupported),
            };
            Ok(result)
        })
    }
    pub(super) fn connect<'js>(
        self: &Rc<Self>,
        ctx: &Ctx<'js>,
        vm: &Rc<Vm<Document>>,
        url: &str,
    ) -> rquickjs::Result<Function<'js>> {
        self.vm.replace(Rc::downgrade(vm));
        self.url.replace(url.to_owned());
        let weak = Rc::downgrade(self);
        Function::new(
            ctx.clone(),
            move |key: i64, generation: Generation, node: NodeId, op: String, arg: String| {
                let this = weak.upgrade()?;
                let result = this.read(key, generation, node, &op, &arg).ok()?;
                serde_json::to_string(&result).ok()
            },
        )
    }
}
fn changes(doc: &Document, root: NodeId, options: &str) -> PortResult<Json> {
    let (since, subtree, attributes, character): (u64, bool, bool, bool) =
        serde_json::from_str(options).map_err(|_| PortError::Invalid)?;
    let log = doc.mutations();
    let start = log.partition_point(|record| record.sequence <= since);
    let mut entries = Vec::new();
    for mutation in &log[start..] {
        let target = mutation.target;
        if target != root && (!subtree || !doc.contains(root, target)?) {
            continue;
        }
        let row = match &mutation.kind {
            MutationKind::Attributes {
                name,
                namespace,
                old_value,
                ..
            } => json!({"type":"attributes","target":target,
                "name":name,"namespace":namespace,"oldValue":if attributes {old_value.as_ref()}else{None}}),
            MutationKind::CharacterData { old_value, .. } => {
                json!({"type":"characterData","target":target,
                "oldValue":character.then_some(old_value)})
            }
            MutationKind::CharacterDataAppend(change) => {
                json!({"type":"characterData","target":target,
                "oldValue":character.then(||change.old_value())})
            }
            MutationKind::ChildList {
                added,
                removed,
                previous_sibling,
                next_sibling,
            } => json!({"type":"childList",
                "target":target,"added":added,"removed":removed,"previous":previous_sibling,"next":next_sibling}),
        };
        entries.push(row);
    }
    Ok(json!([doc.mutation_version(), entries]))
}
