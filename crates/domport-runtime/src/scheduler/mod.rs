//! VM turn boundaries. A microtask checkpoint is separate from a visual frame.
use crate::contract::{PortError, PortResult};
use rquickjs::{Ctx, Runtime};
use std::{
    cell::Cell,
    rc::Rc,
    time::{Duration, Instant},
};

pub(crate) struct TurnBudget {
    deadline: Rc<Cell<Option<Instant>>>,
    duration: Duration,
}
impl TurnBudget {
    pub fn install(runtime: &Runtime, duration: Duration) -> Self {
        let deadline = Rc::new(Cell::new(None));
        let watch = deadline.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            watch.get().is_some_and(|end| Instant::now() >= end)
        })));
        Self { deadline, duration }
    }
    pub fn enter(&self) -> Turn<'_> {
        self.deadline.set(Instant::now().checked_add(self.duration));
        Turn(self)
    }
}
pub(crate) struct Turn<'a>(&'a TurnBudget);
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.deadline.set(None);
    }
}

pub(crate) fn checkpoint(ctx: &Ctx<'_>) -> PortResult<()> {
    ctx.drain_jobs().map_err(|err| {
        let message = err
            .into_value(ctx)
            .ok()
            .and_then(|v| v.as_exception().and_then(|e| e.message()))
            .unwrap_or_else(|| err.to_string());
        PortError::Exception(message)
    })
}
