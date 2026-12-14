//! Logical names and actions survive flattening independently of native view
//! order. The UI owns assistive focus. The document owns DOM focus and all
//! dispatch. No script or native callback runs while this tree is borrowed.
mod names;
mod project;
mod wire;

use crate::{contract::*, dom::Document, forms::Editors};
use std::collections::HashMap;

#[repr(u32)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    Text = 1,
    Heading,
    Button,
    Link,
    Image,
    Editor,
    Checkbox,
    Radio,
    Switch,
    Slider,
    Progress,
    Group,
    List,
    ListItem,
    Status,
    Scroll,
    Tab,
    Option,
    Combobox,
    Alert,
}

pub mod state {
    pub const DISABLED: u32 = 1;
    pub const SELECTED: u32 = 2;
    pub const CHECKED: u32 = 4;
    pub const MIXED: u32 = 8;
    pub const EXPANDED: u32 = 16;
    pub const COLLAPSED: u32 = 32;
    pub const REQUIRED: u32 = 64;
    pub const READ_ONLY: u32 = 128;
    pub const SECURE: u32 = 256;
    pub const MULTILINE: u32 = 512;
    pub const PRESSED: u32 = 1024;
    pub const INVALID: u32 = 2048;
    pub const POLITE: u32 = 4096;
    pub const ASSERTIVE: u32 = 8192;
    pub const CURRENT: u32 = 16384;
    pub const FOCUSED: u32 = 32768;
}

pub mod action {
    pub const ACTIVATE: u32 = 1;
    pub const FOCUS: u32 = 2;
    pub const INCREMENT: u32 = 4;
    pub const DECREMENT: u32 = 8;
    pub const FORWARD: u32 = 16;
    pub const BACKWARD: u32 = 32;
}

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub node: NodeId,
    pub view: Option<NodeId>,
    pub role: Role,
    pub flags: u32,
    pub actions: u32,
    pub name: String,
    pub value: String,
    pub hint: String,
    pub frame: Frame,
    pub fragments: Vec<Frame>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Version {
    revision: Revision,
    viewport: Viewport,
    mutation: u64,
    scroll: u64,
    semantics: u64,
    editors: u64,
}
impl Version {
    fn current(doc: &Document, editors: &Editors) -> Self {
        Self {
            revision: doc.applied_revision(),
            viewport: doc.viewport(),
            mutation: doc.mutation_version(),
            scroll: doc.scroll_version(),
            semantics: doc.semantics_version,
            editors: editors.revision(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Request {
    pub document: DocumentId,
    pub revision: Revision,
    pub sequence: u64,
    pub node: NodeId,
    pub action: u32,
    pub monotonic_ns: u64,
}

#[derive(Default)]
pub struct Tree {
    integer_scroll: bool,
    last: Option<Version>,
    sequence: u64,
    entries: Vec<Entry>,
    allowed: HashMap<NodeId, u32>,
}

impl Tree {
    /// Use this for native hosts whose offsets are whole device pixels.
    pub fn with_integer_scroll() -> Self {
        Self {
            integer_scroll: true,
            ..Self::default()
        }
    }

    /// Check the original owner and publication before deriving a page step.
    /// Non-scroll actions do not require layout or a scroll destination.
    pub fn action_step(
        &self,
        doc: &mut Document,
        editors: &Editors,
        request: Request,
    ) -> PortResult<[f32; 2]> {
        self.validate(doc, editors, request)?;
        if matches!(request.action, action::FORWARD | action::BACKWARD) {
            project::page_for_action(doc, request.node, self.integer_scroll)
        } else {
            Ok([0., 0.])
        }
    }

    pub fn snapshot<T>(
        &mut self,
        doc: &mut Document,
        editors: &mut Editors,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        let version = Version::current(doc, editors);
        if version.revision == 0 || self.last == Some(version) {
            return Ok(None);
        }
        let rows = project::entries(doc, editors, self.integer_scroll)?;
        let version = Version::current(doc, editors);
        // A resize can change the available scroll page or its pixel range
        // without changing a single mounted view.
        if self
            .last
            .is_some_and(|v| v.revision == version.revision && v.viewport == version.viewport)
            && self.entries == rows
        {
            self.last = Some(version);
            return Ok(None);
        }
        let sequence = self.sequence.checked_add(1).ok_or(PortError::Quota)?;
        let data = wire::encode(doc.presentation_id(), version.revision, sequence, &rows)?;
        let result = transfer(data)?;
        self.sequence = sequence;
        self.last = Some(version);
        self.allowed = rows.iter().map(|row| (row.node, row.actions)).collect();
        self.entries = rows;
        Ok(Some(result))
    }

    pub fn validate(&self, doc: &Document, editors: &Editors, request: Request) -> PortResult<()> {
        if request.document != doc.presentation_id()
            || request.revision != doc.applied_revision()
            || request.sequence != self.sequence
            || self.last != Some(Version::current(doc, editors))
        {
            return Err(PortError::Stale);
        }
        if request.monotonic_ns == 0 || !request.action.is_power_of_two() {
            return Err(PortError::Invalid);
        }
        let allowed = self.allowed.get(&request.node).ok_or(PortError::Stale)?;
        if allowed & request.action == 0 {
            return Err(PortError::Denied);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../../../tests/accessibility/core.rs"]
mod tests;
