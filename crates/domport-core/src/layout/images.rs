//! Resource workers return immutable bytes. Only the document thread assigns
//! keys and publishes intrinsic sizes or resolves bytes for a mount.
use crate::contract::{DocumentId, NodeId, PortError, PortResult};
use base64::Engine as _;
use std::{
    collections::HashMap,
    rc::{Rc, Weak},
};

pub const MAX_IMAGE_BYTES: usize = 8 << 20;
pub const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const TOTAL_BYTES: usize = 32 << 20;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSize {
    pub width: u32,
    pub height: u32,
}
impl ImageSize {
    pub fn checked(width: u32, height: u32) -> PortResult<Self> {
        if width == 0 || height == 0 {
            return Err(PortError::Invalid);
        }
        if width > 16_384
            || height > 16_384
            || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS
        {
            return Err(PortError::Quota);
        }
        Ok(Self { width, height })
    }
}
type Inspect = dyn Fn(&[u8]) -> PortResult<ImageSize>;
#[derive(Clone)]
pub struct ImageBackend(Rc<Inspect>);
impl ImageBackend {
    pub fn new(inspect: impl Fn(&[u8]) -> PortResult<ImageSize> + 'static) -> Self {
        Self(Rc::new(inspect))
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageRequest {
    pub document: DocumentId,
    pub node: NodeId,
    pub source: String,
    // None identifies an ordinary src request. A responsive selection owns
    // its slot independently of the fallback src attribute.
    pub(crate) density: Option<u32>,
    serial: u64,
}
#[derive(Clone)]
struct Ready {
    size: ImageSize,
    data: Rc<[u8]>,
}
enum State {
    Pending,
    Ready(Ready),
    Failed,
}
struct Slot {
    request: ImageRequest,
    state: State,
}
#[derive(Default)]
pub(crate) struct Images {
    inspect: Option<Weak<Inspect>>,
    next: u64,
    slots: HashMap<NodeId, Slot>,
    keys: HashMap<u64, NodeId>,
    used: usize,
}
impl Images {
    pub fn enabled(&self) -> bool {
        self.inspect.as_ref().is_some_and(|w| w.strong_count() != 0)
    }
    pub fn register(&mut self, backend: Option<&ImageBackend>) {
        self.inspect = backend.map(|b| Rc::downgrade(&b.0));
        self.slots.clear();
        self.keys.clear();
        self.used = 0;
    }
    pub fn next_document(&self) -> Self {
        Self {
            inspect: self.inspect.clone(),
            ..Default::default()
        }
    }
    pub fn invalidate(&mut self, id: NodeId) {
        if let Some(Slot {
            request,
            state: State::Ready(ready),
        }) = self.slots.remove(&id)
        {
            self.keys.remove(&request.serial);
            self.used -= ready.data.len();
        }
    }
    pub fn discard_subtree(&mut self, tree: &crate::dom::Tree, root: NodeId) {
        if self.slots.is_empty() {
            return;
        }
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            self.invalidate(node);
            if self.slots.is_empty() {
                break;
            }
            pending.extend(tree.nodes[&node].children.iter().copied());
        }
    }
    pub fn begin(
        &mut self,
        document: DocumentId,
        node: NodeId,
        source: &str,
    ) -> PortResult<ImageRequest> {
        self.select(document, node, source, None)
    }
    pub fn select(
        &mut self,
        document: DocumentId,
        node: NodeId,
        source: &str,
        density: Option<f32>,
    ) -> PortResult<ImageRequest> {
        if density.is_some_and(|v| !v.is_finite() || v <= 0.) {
            return Err(PortError::Invalid);
        }
        if source.is_empty() {
            return Err(PortError::Invalid);
        }
        if source.len() > MAX_IMAGE_BYTES * 2 {
            return Err(PortError::Quota);
        }
        // JNI uses signed Long keys. Never issue a key the host must reject.
        if self.next >= i64::MAX as u64 {
            return Err(PortError::Quota);
        }
        self.next += 1;
        self.invalidate(node);
        let request = ImageRequest {
            document,
            node,
            source: source.into(),
            density: density.map(f32::to_bits),
            serial: self.next,
        };
        self.slots.insert(
            node,
            Slot {
                request: request.clone(),
                state: State::Pending,
            },
        );
        Ok(request)
    }
    fn check(&self, request: &ImageRequest) -> PortResult<()> {
        if self
            .slots
            .get(&request.node)
            .is_some_and(|s| s.request == *request && matches!(s.state, State::Pending))
        {
            Ok(())
        } else {
            Err(PortError::Stale)
        }
    }
    pub fn cancel(&mut self, request: &ImageRequest) -> PortResult<()> {
        self.check(request)?;
        self.slots.get_mut(&request.node).unwrap().state = State::Failed;
        Ok(())
    }
    pub fn finish(&mut self, request: &ImageRequest, data: &[u8]) -> PortResult<ImageSize> {
        self.check(request)?;
        if data.is_empty() {
            return Err(PortError::Invalid);
        }
        if data.len() > MAX_IMAGE_BYTES || data.len() + self.used > TOTAL_BYTES {
            return Err(PortError::Quota);
        }
        let inspect = self
            .inspect
            .as_ref()
            .ok_or(PortError::Unsupported)?
            .upgrade()
            .ok_or(PortError::Closed)?;
        let meta = inspect(data)?;
        let raw = ImageSize::checked(meta.width, meta.height)?;
        let size = if let Some(density) = request.density {
            let css_size = |n: u32| (n as f32 / f32::from_bits(density)).round().max(1.) as u32;
            ImageSize::checked(css_size(raw.width), css_size(raw.height))?
        } else {
            raw
        };
        self.slots.get_mut(&request.node).unwrap().state = State::Ready(Ready {
            size,
            data: Rc::from(data),
        });
        self.keys.insert(request.serial, request.node);
        self.used += data.len();
        Ok(raw)
    }
    pub fn local(&mut self, document: DocumentId, node: NodeId, source: &str) {
        if !self.enabled()
            || self
                .slots
                .get(&node)
                .is_some_and(|s| s.request.density.is_some() || s.request.source == source)
        {
            return;
        }
        if !source
            .get(..11)
            .is_some_and(|p| p.eq_ignore_ascii_case("data:image/"))
        {
            return;
        }
        let Ok(request) = self.begin(document, node, source) else {
            return;
        };
        let decoded = || -> Option<Vec<u8>> {
            let (prefix, body) = source.split_once(',')?;
            if !prefix.to_ascii_lowercase().ends_with(";base64")
                || body.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4
            {
                return None;
            }
            let body: Vec<_> = body.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
            base64::engine::general_purpose::STANDARD.decode(&body).ok()
        };
        if decoded().is_none_or(|bytes| self.finish(&request, &bytes).is_err()) {
            let _ = self.cancel(&request);
        }
    }
    pub fn intrinsic(&self, id: NodeId) -> Option<(u64, ImageSize)> {
        let slot = self.slots.get(&id)?;
        if let State::Ready(ready) = &slot.state {
            Some((slot.request.serial, ready.size))
        } else {
            None
        }
    }
    pub fn bytes(&self, key: u64) -> PortResult<Rc<[u8]>> {
        if key == 0 {
            return Err(PortError::Invalid);
        }
        let node = *self.keys.get(&key).ok_or(PortError::Stale)?;
        let ready = self.slots.get(&node).ok_or(PortError::Stale)?;
        match &ready.state {
            State::Ready(image) if ready.request.serial == key => Ok(image.data.clone()),
            _ => Err(PortError::Stale),
        }
    }
}
