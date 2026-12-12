use super::{DocumentId, Frame, NodeId, PortResult, RequestId, Revision};
use std::ops::Range;

/// Native font selection. Keep the original paragraph and TextPort entry
/// point available to hosts that only support regular faces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FontStyle {
    pub weight: u16,
    pub italic: bool,
}
impl Default for FontStyle {
    fn default() -> Self {
        Self {
            weight: 400,
            italic: false,
        }
    }
}
impl FontStyle {
    pub fn valid(self) -> bool {
        (1..=1000).contains(&self.weight)
    }
    pub fn is_normal(&self) -> bool {
        *self == Self::default()
    }
    pub fn encode(self, out: &mut Vec<u8>) -> PortResult<()> {
        if !self.valid() {
            return Err(super::PortError::Invalid);
        }
        out.extend_from_slice(&self.weight.to_le_bytes());
        out.push(u8::from(self.italic));
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Paragraph {
    pub text: String,
    pub family: String,
    pub size: f32,
    pub width: f32,
    pub locale: String,
    pub rtl: bool,
    pub font_revision: u64,
}
#[derive(Clone, Debug, PartialEq)]
pub struct LineFragment {
    pub utf16: Range<u32>,
    pub frame: Frame,
    pub baseline: f32,
    pub caret_x: Vec<f32>,
}
pub trait TextPort {
    fn measure(&mut self, paragraph: &Paragraph) -> PortResult<Vec<LineFragment>>;
}
#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    Focus(Option<NodeId>),
    Edit {
        node: NodeId,
        revision: Revision,
        text: String,
        selection: Range<u32>,
        composition: Option<Range<u32>>,
    },
    Scroll {
        node: NodeId,
        x: f32,
        y: f32,
    },
    Pointer {
        node: NodeId,
        pointer: u32,
        phase: String,
        x: f32,
        y: f32,
    },
}
pub trait InputPort {
    fn send(&mut self, document: DocumentId, input: Input) -> PortResult<()>;
}
#[derive(Clone, Debug, PartialEq)]
pub struct Accessible {
    pub node: NodeId,
    pub name: String,
    pub role: String,
    pub value: String,
    pub states: Vec<String>,
    pub actions: Vec<String>,
    pub frame: Frame,
}
pub trait AccessibilityPort {
    fn update(&mut self, document: DocumentId, ordered: &[Accessible]) -> PortResult<()>;
}
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Principal {
    pub origin: String,
    pub account: String,
    pub app: Option<String>,
    pub top_level: bool,
}
pub trait StoragePort {
    fn get(&self, principal: &Principal, key: &str) -> PortResult<Option<Vec<u8>>>;
    fn put(&mut self, principal: &Principal, key: &str, value: Option<&[u8]>) -> PortResult<()>;
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Method {
    pub capability: String,
    pub major: u32,
    pub min_minor: u32,
    pub method: u32,
    pub scope: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Call {
    pub document: DocumentId,
    pub request: RequestId,
    pub handle: u64,
    pub method: Method,
    pub payload: Vec<u8>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeResult<T> {
    Ok(T),
    Unsupported,
    Incompatible,
    PolicyDenied,
    PermissionDenied,
    Cancelled,
    Failed(String),
}
pub trait PolicyPort {
    fn allows(&self, doc: DocumentId, principal: &Principal, method: &Method) -> bool;
    fn revoke(&mut self, doc: DocumentId);
}
pub trait ExtensionPort {
    fn submit(&mut self, call: Call) -> PortResult<()>;
    fn resolve(
        &mut self,
        doc: DocumentId,
        id: RequestId,
        result: NativeResult<Vec<u8>>,
    ) -> PortResult<()>;
    fn cancel(&mut self, doc: DocumentId, id: RequestId) -> PortResult<()>;
    fn unsubscribe(&mut self, doc: DocumentId, subscription: u64) -> PortResult<()>;
    fn close(&mut self, doc: DocumentId);
}
