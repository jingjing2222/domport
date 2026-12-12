//! Only the private comparison host can request a receipt. Join the active
//! DOM to the acknowledged scene. Do not assign a nearby sibling, generated
//! marker or child document to a container's authored text.
use super::*;
use serde_json::json;

impl Document {
    pub fn observe_scene(
        &self,
        generation: u64,
        revision: u64,
        selector: &str,
    ) -> PortResult<Vec<u8>> {
        self.check()?;
        if self.presentation != generation
            || revision == 0
            || revision != self.applied_revision()
            || self.render_dirty
            || self.mount.busy()
        {
            return Err(PortError::Stale);
        }
        if !(1..=512).contains(&selector.len()) || selector.contains('\0') {
            return Err(PortError::Invalid);
        }
        let target = self
            .query_selector(DOCUMENT_NODE, selector)?
            .ok_or(PortError::NotFound)?;
        let view = self.mount.applied_view(target).ok_or(PortError::NotFound)?;
        let node = self.node_ref(target)?;
        let NodeKind::Element(tag) = &node.kind else {
            return Err(PortError::Invalid);
        };
        let id = node.attributes.get("id").map_or("", String::as_str);
        let bounds = self.layout.complex.as_ref().map_or_else(
            || self.layout.frame(&self.tree, target),
            |e| e.bounds(target),
        );
        let css = self.tree.css(target).ok_or(PortError::NotFound)?;
        let color = |name| {
            crate::block::color(css.get(name))
                .map(|rgba| format!("#{rgba:08x}"))
                .ok_or(PortError::Unsupported)
        };
        let mut labels = HashMap::new();
        let mut extras = Vec::new();
        let mut size = 0usize;
        for (id, kind, text, depth) in self.mount.scene_labels() {
            size = size.saturating_add(text.len());
            if size > 256 * 1024 || labels.len() + extras.len() >= 4096 {
                return Err(PortError::Quota);
            }
            let marker = crate::mount::is_marker(id);
            if depth > 0 || marker {
                extras.push(json!({"view":id,"text":text,"frameDepth":depth,"marker":marker}));
            } else {
                labels.insert(id, (kind, text));
            }
        }
        let mut content = Vec::new();
        for item in self.subtree(target)? {
            if !matches!(&item.kind, NodeKind::Text(_))
                && !matches!(&item.kind, NodeKind::Element(name) if name == "button")
            {
                continue;
            }
            let Some(id) = self.mount.applied_view(item.id) else {
                continue;
            };
            let Some(&(kind, text)) = labels.get(&id) else {
                continue;
            };
            let kind = if kind == ViewKind::Button {
                "control"
            } else {
                "text"
            };
            content.push(json!({"view":id,"text":text,"kind":kind}));
        }
        let bytes = serde_json::to_vec(&json!({
            "generation":generation,"revision":revision,"selector":selector,
            "element":{"id":id,"tag":tag,"view":view,
            "color":color("color")?,"background":color("background-color")?,
            "rect":[bounds.x,bounds.y,bounds.width,bounds.height]},
            "content":content,"extras":extras
        }))
        .map_err(|_| PortError::Invalid)?;
        if bytes.len() > 1 << 20 {
            return Err(PortError::Quota);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observer_follows_the_acked_owner_and_keeps_nested_origins_separate() -> PortResult<()> {
        let page = |generation| {
            Document::new(
                DocumentId {
                    surface: 7,
                    generation,
                },
                Viewport {
                    width: 360.,
                    height: 740.,
                    scale: 2.,
                },
            )
        };
        let mut doc = page(1)?;
        let outer = doc.create_element("section")?;
        doc.set_attribute(outer, "id", Some("panel"))?;
        doc.set_style(outer, "color", "#112233")?;
        doc.append_child(doc.body()?, outer)?;
        let link = doc.create_element("a")?;
        doc.set_style(link, "color", "blue")?;
        doc.append_child(outer, link)?;
        let text = doc.create_text("first")?;
        doc.append_child(link, text)?;
        let button = doc.create_element("button")?;
        doc.append_child(outer, button)?;
        let label = doc.create_text("tap")?;
        doc.append_child(button, label)?;
        let iframe = doc.create_element("iframe")?;
        doc.append_child(outer, iframe)?;
        let mut sub = page(2)?;
        let child_text = sub.create_text("embedded")?;
        sub.append_child(sub.body()?, child_text)?;
        doc.publish_frame(iframe, sub.take_frame_scene()?.unwrap())?;
        let batch = doc.flush()?.unwrap();
        let read =
            |doc: &Document, generation| doc.observe_scene(generation, batch.revision, "#panel");
        assert_eq!(read(&doc, 1), Err(PortError::Stale));
        doc.ack(1, batch.revision, true)?;
        assert_eq!(read(&doc, 2), Err(PortError::Stale));
        let proof: serde_json::Value = serde_json::from_slice(&read(&doc, 1)?).unwrap();
        assert_eq!(proof["element"]["color"], "#112233ff");
        assert_eq!(proof["element"]["view"], outer);
        assert_eq!(
            proof["content"],
            json!([{"kind":"text","text":"first","view":text},
            {"kind":"control","text":"tap","view":button}])
        );
        assert_eq!(proof["extras"][0]["text"], "embedded");
        assert_eq!(proof["extras"][0]["frameDepth"], 1);
        assert_ne!(proof["extras"][0]["view"], child_text);
        doc.set_text(text, "replacement")?;
        assert_eq!(read(&doc, 1), Err(PortError::Stale));
        let second = doc.flush()?.unwrap();
        doc.ack(1, second.revision, true)?;
        assert_eq!(read(&doc, 1), Err(PortError::Stale));
        assert_eq!(
            doc.observe_scene(1, second.revision, ""),
            Err(PortError::Invalid)
        );
        Ok(())
    }
}
