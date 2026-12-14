use super::{Frame, MountBatch, Tap, Viewport};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

pub type NodeId = u64;
pub type ListenerId = u64;
pub type Generation = u64;
pub type Revision = u64;
pub type SurfaceId = u64;
pub type RequestId = u64;
pub type SharedDocument = Rc<RefCell<dyn DocumentPort>>;
pub type PortResult<T> = Result<T, PortError>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PortError {
    Unsupported,
    Invalid,
    Stale,
    Closed,
    Busy,
    Denied,
    Incompatible,
    Io,
    Exception(String),
    NotFound,
    Hierarchy,
    Syntax,
    WrongDocument,
    WrongThread,
    Quota,
}
impl std::fmt::Display for PortError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for PortError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DocumentId {
    pub surface: SurfaceId,
    pub generation: Generation,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Document,
    Fragment,
    Element(String),
    Text(String),
    Comment(String),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeSnapshot {
    pub id: NodeId,
    pub kind: NodeKind,
    pub parent: Option<NodeId>,
    pub children: Vec<NodeId>,
    pub attributes: BTreeMap<String, String>,
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ListenerOptions {
    pub capture: bool,
    pub once: bool,
    pub passive: bool,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Listener {
    pub id: ListenerId,
    pub node: NodeId,
    pub options: ListenerOptions,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventPath {
    pub target: NodeId,
    /// Target first, last ancestor last. Listener entries are in dispatch order.
    pub nodes: Vec<NodeId>,
    pub listeners: Vec<Listener>,
}

/// Document-thread only. No callback can run while this port is borrowed.
/// A node ID stays unique for its generation, including while detached.
pub trait DocumentPort {
    fn identity(&self) -> DocumentId;
    /// A parser can have a Document node before it has an HTML or body element.
    /// Minimal script-only test doubles may expose only their mounted body.
    fn root_document_node(&self) -> Option<NodeId> {
        None
    }
    fn body(&self) -> PortResult<NodeId>;
    fn node(&self, id: NodeId) -> PortResult<NodeSnapshot>;
    fn create_element(&mut self, local_name: &str) -> PortResult<NodeId>;
    fn create_text(&mut self, _data: &str) -> PortResult<NodeId> {
        Err(PortError::Unsupported)
    }
    fn insert_before(
        &mut self,
        parent: NodeId,
        child: NodeId,
        before: Option<NodeId>,
    ) -> PortResult<()>;
    fn append_child(&mut self, parent: NodeId, child: NodeId) -> PortResult<()> {
        self.insert_before(parent, child, None)
    }
    fn remove_child(&mut self, parent: NodeId, child: NodeId) -> PortResult<()>;
    fn set_attribute(
        &mut self,
        _node: NodeId,
        _name: &str,
        _value: Option<&str>,
    ) -> PortResult<()> {
        Err(PortError::Unsupported)
    }
    fn set_text(&mut self, _node: NodeId, _data: &str) -> PortResult<()> {
        Err(PortError::Unsupported)
    }
    /// Accept CSS property names, e.g. "background-color". The JS binding maps camelCase.
    fn set_style(&mut self, node: NodeId, name: &str, value: &str) -> PortResult<()>;
    fn style(&self, node: NodeId, name: &str) -> PortResult<String>;
    fn frame(&mut self, node: NodeId) -> PortResult<Frame>;
    /// Axis-aligned viewport bounds after ancestor scroll and transforms.
    fn bounding_rect(&mut self, node: NodeId) -> PortResult<Frame> {
        self.frame(node)
    }
    fn scroll_metrics(&mut self, node: NodeId) -> PortResult<[f32; 6]> {
        let f = self.frame(node)?;
        Ok([0., 0., f.width, f.height, f.width, f.height])
    }
    fn set_scroll(&mut self, _node: NodeId, _x: f32, _y: f32) -> PortResult<()> {
        Err(PortError::Unsupported)
    }
    fn offset_width(&mut self, node: NodeId) -> PortResult<i32> {
        Ok(self.frame(node)?.width.round() as i32)
    }
    fn add_listener(
        &mut self,
        node: NodeId,
        kind: &str,
        id: ListenerId,
        options: ListenerOptions,
    ) -> PortResult<()>;
    fn remove_listener(&mut self, node: NodeId, kind: &str, id: ListenerId) -> PortResult<()>;
    fn event_path(&self, node: NodeId, kind: &str) -> PortResult<EventPath>;
    fn click(&self, tap: Tap) -> PortResult<EventPath>;
    fn resize(&mut self, _viewport: Viewport) -> PortResult<()> {
        Err(PortError::Unsupported)
    }
    fn flush(&mut self) -> PortResult<Option<MountBatch>> {
        Err(PortError::Unsupported)
    }
    /// For applied=false pass the actual revision the UI still has.
    fn ack(
        &mut self,
        _generation: Generation,
        _revision: Revision,
        _applied: bool,
    ) -> PortResult<()> {
        Err(PortError::Unsupported)
    }
    fn close(&mut self);
}
