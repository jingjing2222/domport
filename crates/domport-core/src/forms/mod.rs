//! Editing state is per document, independent of the last rendered value.
//! Native sequence numbers order real input. Command numbers order script
//! changes. A host applies only a command based on its latest native edit.
mod text;
use crate::{contract::*, dom::Document};
use std::collections::{HashMap, HashSet};
pub use text::{Snapshot, difference, length, slice, snap};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    Focus,
    Blur,
    Selection,
    Insert,
    Composition,
    DeleteBackward,
    DeleteForward,
    Paste,
    LineBreak,
    Replacement,
    Undo,
    Redo,
}

#[derive(Debug, Clone)]
pub struct Edit {
    pub source: Tap,
    pub sequence: u64,
    pub based_on: u64,
    pub intent: Intent,
    pub text: Snapshot,
}

#[derive(Debug)]
pub struct Pending {
    pub node: NodeId,
    pub edit: Edit,
    pub previous: Snapshot,
    pub inserted: String,
    pub input_type: &'static str,
    pub selection_changed: bool,
    pub changed: bool,
    pub started: bool,
    pub ended: bool,
    pub composing: bool,
    pub update: Option<String>,
    pub end_data: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Config {
    multiline: bool,
    disabled: bool,
    read_only: bool,
    password: bool,
    editable: bool,
}

fn config(doc: &Document, id: NodeId) -> PortResult<Option<Config>> {
    let node = doc.node_ref(id)?;
    let NodeKind::Element(tag) = &node.kind else {
        return Ok(None);
    };
    let multiline = tag == "textarea";
    if !multiline && tag != "input" {
        return Ok(None);
    }
    let attrs = &node.attributes;
    let kind = attrs
        .get("type")
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    Ok(Some(Config {
        multiline,
        disabled: doc.matches(id, ":disabled")?,
        read_only: attrs.contains_key("readonly"),
        password: !multiline && kind == "password",
        editable: multiline
            || !matches!(
                kind.as_str(),
                "hidden"
                    | "radio"
                    | "checkbox"
                    | "file"
                    | "button"
                    | "submit"
                    | "reset"
                    | "range"
                    | "image"
                    | "color"
            ),
    }))
}

fn sanitize(value: &str, multiline: bool) -> String {
    if multiline {
        value.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        value.replace(['\r', '\n'], "")
    }
}

fn default_value(doc: &Document, id: NodeId, config: Config) -> PortResult<String> {
    if config.multiline {
        return Ok(sanitize(&doc.text_content(id)?, true));
    }
    Ok(sanitize(
        doc.node_ref(id)?
            .attributes
            .get("value")
            .map_or("", String::as_str),
        false,
    ))
}

#[derive(Debug, Clone, Default)]
struct Control {
    config: Config,
    state: Snapshot,
    // Forward and undirected selections have the same native endpoints.
    // Keep the DOM distinction without changing the editor wire format.
    directional: bool,
    dirty: bool,
    focused: bool,
    native: u64,
    // Most recent native snapshot before controlled JS effects. The next
    // input may already be queued before those effects reach the UI.
    native_base: Option<(u64, Snapshot, bool)>,
    // Earliest command valid for this particular mounted editor.
    mounted: Option<(NodeId, u64)>,
    command: u64,
    pending_value: Option<String>,
}

#[derive(Debug)]
struct Command {
    view: NodeId,
    command: u64,
    native: u64,
    flags: u32,
    state: Snapshot,
}

#[derive(Default)]
pub struct Editors {
    controls: HashMap<NodeId, Control>,
    active: Option<NodeId>,
    serial: u64,
    sequence: u64,
    scanned: Option<(Revision, u64)>,
    commands: Vec<Command>,
    queued_bytes: usize,
}

impl Editors {
    /// Keep DOM values and selections. Retire the unacknowledged native
    /// connection and republish each mounted control under a new command.
    pub fn resume_presentation(&mut self) {
        self.sequence = 0;
        self.scanned = None;
        self.commands.clear();
        self.queued_bytes = 0;
        for field in self.controls.values_mut() {
            field.mounted = None;
            field.native = 0;
            field.native_base = None;
            field.state.marked = None;
            field.pending_value = None;
        }
    }
    pub(crate) fn revision(&self) -> u64 {
        self.serial
    }

    fn ensure(&mut self, doc: &Document, id: NodeId) -> PortResult<bool> {
        let Some(config) = config(doc, id)? else {
            return Ok(false);
        };
        let field = self.controls.entry(id).or_default();
        let mut changed = field.config != config;
        let reenabled = field.config.disabled && !config.disabled;
        field.config = config;
        if !field.dirty {
            let default = default_value(doc, id, config)?;
            if default != field.state.value {
                field.state.value = default;
                field.state.normalize_selection();
                changed = true;
            }
        }
        if config.disabled {
            field.focused = false;
            field.state.marked = None;
            field.pending_value = None;
            field.native_base = None;
            if self.active == Some(id) {
                self.active = None;
            }
        }
        if changed {
            self.publish(id)?;
            if reenabled {
                // Reusing the same view must not revive packets queued by
                // the input session that was just disabled.
                let field = self.controls.get_mut(&id).unwrap();
                if let Some((_, floor)) = &mut field.mounted {
                    *floor = field.command;
                }
            }
        }
        Ok(true)
    }

    fn publish(&mut self, node: NodeId) -> PortResult<()> {
        let field = self.controls.get_mut(&node).ok_or(PortError::NotFound)?;
        let Some((view, _)) = field.mounted else {
            return Ok(());
        };
        let config = field.config;
        field.state.validate()?;
        if self.commands.len() >= 16_384 || self.queued_bytes + field.state.value.len() > 16 << 20 {
            return Err(PortError::Quota);
        }
        self.serial = self.serial.checked_add(1).ok_or(PortError::Quota)?;
        field.command = self.serial;
        self.queued_bytes += field.state.value.len();
        self.commands.push(Command {
            view,
            command: self.serial,
            native: field.native,
            state: field.state.clone(),
            flags: u32::from(field.focused)
                | (u32::from(config.multiline) << 1)
                | (u32::from(config.disabled) << 2)
                | (u32::from(config.read_only) << 3)
                | (u32::from(config.password) << 4)
                | (u32::from(field.state.backward) << 5)
                | (u32::from(config.editable) << 6),
        });
        Ok(())
    }

    pub fn value(&mut self, doc: &Document, id: NodeId) -> PortResult<String> {
        if !self.ensure(doc, id)? {
            return Err(PortError::Invalid);
        }
        let field = &self.controls[&id];
        Ok(field
            .pending_value
            .as_ref()
            .unwrap_or(&field.state.value)
            .clone())
    }

    pub fn selection(&mut self, doc: &Document, id: NodeId) -> PortResult<Vec<u32>> {
        if !self.ensure(doc, id)? {
            return Err(PortError::Invalid);
        }
        let field = &self.controls[&id];
        let state = &field.state;
        Ok(vec![
            state.selection.start,
            state.selection.end,
            u32::from(state.backward),
            u32::from(field.directional),
        ])
    }

    pub fn write(&mut self, doc: &Document, id: NodeId, next: &str) -> PortResult<()> {
        if !self.ensure(doc, id)? {
            return Err(PortError::Invalid);
        }
        let field = self.controls.get_mut(&id).unwrap();
        let value = sanitize(next, field.config.multiline);
        if value.len() > 1 << 20 {
            return Err(PortError::Quota);
        }
        field.dirty = true;
        field.pending_value = None;
        if value == field.state.value {
            return Ok(());
        }
        if field.state.marked.is_some() {
            // Script reads its assignment immediately. Keep the native IME's
            // marked text intact. The next IME packet, including an unmark,
            // supersedes this assignment. A compositionend handler may commit
            // a fresh controlled value once the OS releases its range.
            field.pending_value = Some(value);
            return Ok(());
        }
        let end = length(&value);
        field.directional = false;
        field.state = Snapshot {
            value,
            selection: end..end,
            ..Default::default()
        };
        self.publish(id)
    }

    pub fn select(
        &mut self,
        doc: &Document,
        id: NodeId,
        start: u32,
        end: u32,
        direction: &str,
    ) -> PortResult<()> {
        if !self.ensure(doc, id)? {
            return Err(PortError::Invalid);
        }
        let field = self.controls.get_mut(&id).unwrap();
        let state = &mut field.state;
        if state.marked.is_some() {
            return Ok(());
        }
        let selection = snap(&state.value, start..end);
        let backward = direction == "backward" && !selection.is_empty();
        field.directional = matches!(direction, "backward" | "forward");
        if selection == state.selection && state.backward == backward {
            return Ok(());
        }
        state.selection = selection;
        state.backward = backward;
        self.publish(id)
    }

    pub fn replace(
        &mut self,
        doc: &Document,
        id: NodeId,
        text: &str,
        range: std::ops::Range<u32>,
        mode: &str,
    ) -> PortResult<()> {
        if !self.ensure(doc, id)? {
            return Err(PortError::Invalid);
        }
        let field = self.controls.get_mut(&id).unwrap();
        if field.state.marked.is_some() {
            return Ok(());
        }
        field
            .state
            .replace_control(range, text, field.config.multiline, mode)?;
        field.directional = false;
        field.dirty = true;
        self.publish(id)
    }

    pub fn focus(&mut self, doc: &Document, id: NodeId, focused: bool) -> PortResult<()> {
        if !self.ensure(doc, id)? {
            return Ok(());
        }
        let field = &self.controls[&id];
        if field.config.disabled || !field.config.editable || field.focused == focused {
            return Ok(());
        }
        if focused
            && let Some(old) = self.active
            && old != id
        {
            self.focus(doc, old, false)?;
        }
        let field = self.controls.get_mut(&id).unwrap();
        field.focused = focused;
        if focused {
            self.active = Some(id);
        } else {
            if self.active == Some(id) {
                self.active = None;
            }
            field.state.marked = None;
            field.pending_value = None;
        }
        self.publish(id)
    }

    /// Validate against the acknowledged view revision before running any
    /// handlers. Never hold a borrow of the editor model across user code.
    pub fn prepare(&mut self, doc: &Document, mut event: Edit) -> PortResult<Pending> {
        if event.source.generation != doc.presentation_id().generation {
            return Err(PortError::Stale);
        }
        event.source.generation = doc.identity().generation;
        if event.sequence <= self.sequence || event.source.monotonic_ns == 0 {
            return Err(PortError::Stale);
        }
        let id = doc.click(event.source)?.target;
        if !self.ensure(doc, id)? {
            return Err(PortError::Stale);
        }
        let field = self.controls.get_mut(&id).unwrap();
        let Some((view, floor)) = field.mounted else {
            return Err(PortError::Stale);
        };
        if event.source.view_id != view || event.based_on < floor || event.based_on > field.command
        {
            return Err(PortError::Stale);
        }
        if field.config.disabled || !field.config.editable {
            return Err(PortError::Denied);
        }
        event.text.validate()?;
        if !field.config.multiline && event.text.value.contains(['\r', '\n']) {
            return Err(PortError::Invalid);
        }
        event.text.normalize_selection();
        let stale = field
            .native_base
            .as_ref()
            .filter(|(command, _, _)| event.based_on < field.command && event.based_on <= *command);
        let old = stale.map_or(&field.state, |(_, state, _)| state);
        let new = &event.text;
        let changed = old.value != new.value;
        if changed && field.config.read_only {
            return Err(PortError::Denied);
        }
        let (removed, inserted) = difference(&old.value, &new.value);
        let selection_changed = old.selection != new.selection || old.backward != new.backward;
        let before = old.composition()?;
        let after = new.composition()?;
        let started = before.is_none() && after.is_some();
        let ended = before.is_some() && after.is_none();
        let composing = after.is_some();
        let update =
            after.filter(|value| before.as_ref() != Some(value) || old.marked != new.marked);
        let end_data = if ended {
            Some(if changed {
                inserted.clone()
            } else {
                before.unwrap_or_default()
            })
        } else {
            None
        };
        let input_type = match event.intent {
            _ if composing || ended => "insertCompositionText",
            Intent::DeleteForward => "deleteContentForward",
            Intent::DeleteBackward => "deleteContentBackward",
            Intent::LineBreak => "insertLineBreak",
            Intent::Paste => "insertFromPaste",
            Intent::Replacement => "insertReplacementText",
            Intent::Undo => "historyUndo",
            Intent::Redo => "historyRedo",
            _ if !removed.is_empty() && inserted.is_empty() => "deleteContentBackward",
            _ => "insertText",
        };
        let previous = old.clone();
        // beforeinput and its data must describe the actual preceding native
        // contents, even when a controlled JS write was in flight.
        if let Some((_, _, directional)) = stale {
            field.directional = *directional;
            field.state = previous.clone();
        }
        field.pending_value = None;
        Ok(Pending {
            node: id,
            edit: event,
            previous,
            inserted,
            input_type,
            selection_changed,
            changed,
            started,
            ended,
            composing,
            update,
            end_data,
        })
    }

    pub fn finish(&mut self, step: &Pending, allow: bool) -> PortResult<()> {
        if step.edit.sequence <= self.sequence {
            return Err(PortError::Stale);
        }
        let field = self.controls.get_mut(&step.node).ok_or(PortError::Stale)?;
        self.sequence = step.edit.sequence;
        field.native = step.edit.sequence;
        if step.edit.intent == Intent::Focus {
            field.focused = true;
            self.active = Some(step.node);
        } else if step.edit.intent == Intent::Blur {
            field.focused = false;
            if self.active == Some(step.node) {
                self.active = None;
            }
        }
        if allow {
            field.pending_value = None;
            if step.changed || step.selection_changed {
                field.directional = !step.edit.text.selection.is_empty();
            }
            field.state = step.edit.text.clone();
            field.dirty |= step.changed;
        }
        // Even a cancellation has an acknowledgment. A later native edit
        // will already have moved beyond its base and reject this rollback.
        self.publish(step.node)?;
        let field = self.controls.get_mut(&step.node).unwrap();
        field.native_base = Some((field.command, field.state.clone(), field.directional));
        Ok(())
    }

    pub fn plan<T>(
        &mut self,
        doc: &Document,
        transfer: impl FnOnce(Vec<u8>) -> PortResult<T>,
    ) -> PortResult<Option<T>> {
        let revision = doc.applied_revision();
        if revision == 0 {
            return Ok(None);
        }
        let version = (revision, doc.mutation_version());
        if self.scanned != Some(version) {
            let mut seen = HashSet::new();
            if let Ok(body) = doc.body() {
                for node in doc.subtree(body)? {
                    if !matches!(&node.kind,NodeKind::Element(tag) if tag=="input" || tag=="textarea")
                    {
                        continue;
                    }
                    if matches!(&node.kind,NodeKind::Element(tag) if tag=="input")
                        && crate::block::input_button(node).is_some()
                    {
                        continue;
                    }
                    let id = node.id;
                    let Some(view) = doc.applied_view(id)? else {
                        continue;
                    };
                    self.ensure(doc, id)?;
                    seen.insert(id);
                    if self.controls[&id].mounted.is_none() {
                        let field = self.controls.get_mut(&id).unwrap();
                        field.mounted =
                            Some((view, self.serial.checked_add(1).ok_or(PortError::Quota)?));
                        self.publish(id)?;
                    }
                }
            }
            for (id, field) in &mut self.controls {
                if !seen.contains(id) {
                    field.mounted = None;
                    field.native = 0;
                    field.native_base = None;
                    field.focused = false;
                    field.state.marked = None;
                    field.pending_value = None;
                    if self.active == Some(*id) {
                        self.active = None;
                    }
                }
            }
            self.commands.retain(|command| {
                doc.applied_node(command.view)
                    .ok()
                    .flatten()
                    .is_some_and(|id| seen.contains(&id))
            });
            self.scanned = Some(version);
        }
        if self.commands.is_empty() {
            self.queued_bytes = 0;
            return Ok(None);
        }
        let identity = doc.presentation_id();
        let mut bytes = b"DPE1".to_vec();
        bytes.extend((self.commands.len() as u32).to_le_bytes());
        for id in [identity.surface, identity.generation, revision] {
            bytes.extend(id.to_le_bytes());
        }
        for command in &self.commands {
            for id in [command.view, command.command, command.native] {
                bytes.extend(id.to_le_bytes());
            }
            let state = &command.state;
            for value in [
                command.flags,
                state.selection.start,
                state.selection.end,
                state.marked.as_ref().map_or(u32::MAX, |m| m.start),
                state.marked.as_ref().map_or(u32::MAX, |m| m.end),
                state.value.len() as u32,
            ] {
                bytes.extend(value.to_le_bytes());
            }
            bytes.extend(state.value.as_bytes());
        }
        let output = transfer(bytes)?;
        self.commands.clear();
        self.queued_bytes = 0;
        Ok(Some(output))
    }
}

#[cfg(test)]
#[path = "../../../../tests/ime/core.rs"]
mod tests;
