//! SVG text uses a shared pen in the viewport's user space. Position the
//! measured fragments before composing CSS transforms or scroll offsets.
use super::*;

fn position(node: &NodeSnapshot, name: &str, basis: f32) -> Option<f32> {
    let value = node
        .attributes
        .get(name)?
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .find(|v| !v.is_empty())?;
    value
        .parse::<f32>()
        .ok()
        .or_else(|| crate::style::used_length(value, basis))
        .filter(|v| v.is_finite())
}

fn union(a: Frame, b: Frame) -> Frame {
    let x = a.x.min(b.x);
    let y = a.y.min(b.y);
    Frame {
        x,
        y,
        width: (a.x + a.width).max(b.x + b.width) - x,
        height: (a.y + a.height).max(b.y + b.height) - y,
    }
}

impl Engine {
    pub(super) fn svg_text(&mut self, tree: &Tree) -> PortResult<()> {
        for index in 0..self.order.len() {
            let id = self.order[index];
            if tree.is_svg(id)
                && matches!(&tree.nodes[&id].kind,NodeKind::Element(tag) if tag=="text")
            {
                self.svg_run(tree, id)?;
            }
        }
        Ok(())
    }

    fn svg_run(&mut self, tree: &Tree, root: NodeId) -> PortResult<()> {
        let Some(parent) = self.boxes[&root].parent else {
            return Ok(());
        };
        let viewport = self.boxes[&parent].frame;
        let (mut x, mut y) = (0., 0.);
        let mut pending = vec![root];
        let mut nodes = Vec::new();
        let mut bounds = HashMap::<NodeId, Frame>::new();
        while let Some(id) = pending.pop() {
            let Some(item) = self.boxes.get(&id) else {
                continue;
            };
            let node = &tree.nodes[&id];
            match &node.kind {
                NodeKind::Element(tag) if matches!(tag.as_str(), "text" | "tspan" | "a") => {
                    x = position(node, "x", viewport.width).unwrap_or(x)
                        + position(node, "dx", viewport.width).unwrap_or(0.);
                    y = position(node, "y", viewport.height).unwrap_or(y)
                        + position(node, "dy", viewport.height).unwrap_or(0.);
                    pending.extend(node.children.iter().rev());
                    nodes.push(id);
                }
                NodeKind::Text(text) => {
                    let Some(style) = item.parent.and_then(|id| tree.css(id)) else {
                        continue;
                    };
                    // Without a registered face leave the platform's normal
                    // text measurement in place for the entire run.
                    let Some(font) = tree.font_face(style.get("font-family")) else {
                        return Ok(());
                    };
                    let scale = style.font_size() / f32::from(font.units_per_em());
                    let width = text
                        .chars()
                        .map(|c| {
                            let glyph = font.glyph_index(c).unwrap_or(ttf_parser::GlyphId(0));
                            f32::from(font.glyph_hor_advance(glyph).unwrap_or(0))
                        })
                        .sum::<f32>()
                        * scale;
                    let ascent = f32::from(font.ascender()) * scale;
                    let descent = f32::from(font.descender()) * scale;
                    let rect = Frame {
                        x: viewport.x + x,
                        y: viewport.y + y - ascent,
                        width,
                        height: (ascent - descent).max(0.),
                    };
                    if !finite(rect) {
                        return Err(PortError::Invalid);
                    }
                    bounds.insert(id, rect);
                    nodes.push(id);
                    x += width;
                }
                _ => {}
            }
        }
        // Accumulate each span's bounds in reverse document order, then
        // make its local origin relative to its actual layout parent.
        for &id in nodes.iter().skip(1).rev() {
            if let (Some(parent), Some(rect)) = (self.boxes[&id].parent, bounds.get(&id).copied()) {
                bounds
                    .entry(parent)
                    .and_modify(|f| *f = union(*f, rect))
                    .or_insert(rect);
            }
        }
        for id in nodes {
            let Some(&rect) = bounds.get(&id) else {
                continue;
            };
            let parent = self.boxes[&id].parent.ok_or(PortError::Hierarchy)?;
            let base = self.boxes[&parent].frame;
            let item = self.boxes.get_mut(&id).unwrap();
            item.frame = rect;
            item.local = Frame {
                x: rect.x - base.x,
                y: rect.y - base.y,
                ..rect
            };
            if !finite(item.local) {
                return Err(PortError::Invalid);
            }
            item.client = [rect.width, rect.height];
            item.extent = item.client;
            if let Some(css) = tree.css(id) {
                item.matrix = Affine::for_style(css, item.local);
            }
        }
        Ok(())
    }
}
