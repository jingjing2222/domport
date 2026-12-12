use super::*;

impl Engine {
    /// An empty inline contributes an insertion position to its current
    /// line. Taffy's block fallback would put it below the preceding atom.
    pub(super) fn inline_markers(&mut self, tree: &Tree) {
        for &parent in &self.order {
            let content = &tree.nodes[&parent].children;
            if content.len() < 2
                || !matches!(
                    tree.style(parent, "display"),
                    "block" | "inline" | "inline-block" | "list-item"
                )
            {
                continue;
            }
            let mut end = None;
            for &id in content {
                let Some(item) = self.boxes.get(&id) else {
                    continue;
                };
                if item.parent != Some(parent)
                    || matches!(tree.style(id, "position"), "absolute" | "fixed")
                {
                    continue;
                }
                let node = &tree.nodes[&id];
                match tree.style(id, "display") {
                    "inline-block" | "inline-grid" | "inline-flex" => {
                        let rtl = tree.style(parent, "direction") == "rtl";
                        let offset = if rtl { 0. } else { item.local.width };
                        end = Some((item.local.x + offset, item.local.y));
                    }
                    "inline"
                        if node.children.is_empty()
                            && matches!(&node.kind, NodeKind::Element(tag) if !matches!(tag.as_str(),"img"|"svg"|"iframe"|"object"|"embed"|"canvas"|"video"|"audio"|"br"|"wbr")) =>
                    {
                        if let Some((x, y)) = end {
                            let base = self.boxes[&parent].frame;
                            let item = self.boxes.get_mut(&id).unwrap();
                            item.local = Frame {
                                x,
                                y,
                                width: 0.,
                                height: item.local.height,
                            };
                            item.frame = Frame {
                                x: base.x + x,
                                y: base.y + y,
                                ..item.local
                            };
                            item.client[0] = 0.;
                            item.extent[0] = 0.;
                        }
                    }
                    _ => end = None,
                }
            }
        }
    }
}
