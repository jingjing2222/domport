//! A replacement is committed at a document turn boundary. Do not construct
//! another QuickJS realm or invalidate the executing stack inside its callback.
use super::*;
use rquickjs::{Ctx, Exception, Function};
use std::{cell::RefCell, collections::VecDeque, io::Read};

#[derive(Default)]
struct Pending {
    opening: bool,
    script_input: bool,
    ended: bool,
    bytes: VecDeque<u8>,
}

#[derive(Default)]
pub(super) struct Markup(Rc<RefCell<Pending>>);
impl Markup {
    pub fn install(&self, vm: &Vm<Document>, loader: &HtmlLoader, limit: usize) -> PortResult<()> {
        let owner = Rc::downgrade(&self.0);
        loader.replacement_pending(move || owner.upgrade().is_none_or(|p| p.borrow().opening));
        let pending = Rc::downgrade(&self.0);
        let active = loader.active_point();
        vm.turn(|ctx| {
            let dynamic =
                Function::new(ctx.clone(), move |ctx: Ctx<'_>, op: u8, value: String| {
                    let strong = pending
                        .upgrade()
                        .ok_or_else(|| Exception::throw_message(&ctx, "Retired document"))?;
                    let mut state = strong
                        .try_borrow_mut()
                        .map_err(|_| Exception::throw_message(&ctx, "Document busy"))?;
                    match op {
                        0 => {
                            state.opening = true;
                            state.ended = false;
                            state.bytes.clear();
                        }
                        1 => {
                            if !state.opening && (!state.script_input || active()) {
                                return Ok(false);
                            }
                            if state.ended {
                                return Err(Exception::throw_message(&ctx, "Closed markup stream"));
                            }
                            if value.len() > limit.saturating_sub(state.bytes.len())
                                || state.bytes.try_reserve(value.len()).is_err()
                            {
                                return Err(Exception::throw_range(&ctx, "Markup quota"));
                            }
                            state.bytes.extend(value.as_bytes());
                        }
                        2 => {
                            if state.opening || state.script_input {
                                state.ended = true;
                            }
                        }
                        _ => {
                            return Err(Exception::throw_message(&ctx, "Invalid markup operation"));
                        }
                    }
                    Ok(true)
                })?;
            let install: Function = ctx.eval(include_str!("markup.js"))?;
            install.call::<_, ()>((dynamic,))
        })
    }
    pub fn replacing(&self) -> bool {
        self.0.borrow().opening
    }
    pub fn adopt(&self, old: &Self) {
        let mut previous = old.0.take();
        previous.opening = false;
        previous.script_input = true;
        self.0.replace(previous);
    }
    pub fn clear(&mut self) {
        self.0 = Rc::default();
    }
    /// Discard pending input while retaining the installed document.open hook.
    pub fn discard_input(&self) {
        self.0.take();
    }
    pub fn queued(&self) -> usize {
        self.0.borrow().bytes.len()
    }
    pub fn drain(&self, out: &mut [u8]) -> PortResult<Option<usize>> {
        let mut state = self.0.borrow_mut();
        if state.bytes.is_empty() && !state.ended {
            return Ok(None);
        }
        state.bytes.read(out).map(Some).map_err(|_| PortError::Io)
    }
}
