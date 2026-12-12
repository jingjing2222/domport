//! One thread-confined QuickJS runtime, context and wrapper cache per document.
//! Values held by Rust are dropped before their runtime, including on errors.
use crate::{
    bindings,
    contract::*,
    scheduler::{self, TurnBudget},
};
use rquickjs::{
    CatchResultExt, Context, Ctx, FromJs, Function, Persistent, Runtime, context::EvalOptions,
};
use std::{cell::RefCell, rc::Rc, time::Duration};

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub heap_bytes: usize,
    pub stack_bytes: usize,
    pub turn_timeout: Duration,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            heap_bytes: 128 * 1024 * 1024,
            stack_bytes: 384 * 1024,
            turn_timeout: Duration::from_secs(5),
        }
    }
}

struct Realm {
    dispatch: Persistent<Function<'static>>,
    context: Context,
    runtime: Runtime,
    budget: TurnBudget,
}
pub struct Vm {
    realm: Option<Realm>,
    document: SharedDocument,
    id: DocumentId,
    diagnostics: Rc<RefCell<Vec<String>>>,
}
fn exception(error: impl std::fmt::Display) -> PortError {
    PortError::Exception(error.to_string())
}

impl Vm {
    pub fn new(document: SharedDocument) -> PortResult<Self> {
        Self::with_limits(document, Limits::default())
    }
    pub fn with_limits(document: SharedDocument, limits: Limits) -> PortResult<Self> {
        let id = document
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .identity();
        if id.surface == 0
            || id.generation == 0
            || limits.heap_bytes == 0
            || limits.stack_bytes == 0
            || limits.turn_timeout.is_zero()
            || std::time::Instant::now()
                .checked_add(limits.turn_timeout)
                .is_none()
        {
            return Err(PortError::Invalid);
        }
        let runtime = Runtime::new().map_err(exception)?;
        runtime.set_memory_limit(limits.heap_bytes);
        runtime.set_max_stack_size(limits.stack_bytes);
        let context = Context::full(&runtime).map_err(exception)?;
        let diagnostics = Rc::new(RefCell::new(vec![]));
        let dispatch = context.with(|ctx| {
            let f = bindings::install(&ctx, document.clone(), diagnostics.clone())
                .catch(&ctx)
                .map_err(exception)?;
            Ok::<_, PortError>(Persistent::save(&ctx, f))
        })?;
        let budget = TurnBudget::install(&runtime, limits.turn_timeout);
        Ok(Self {
            realm: Some(Realm {
                dispatch,
                context,
                runtime,
                budget,
            }),
            document,
            id,
            diagnostics,
        })
    }
    pub fn identity(&self) -> DocumentId {
        self.id
    }
    pub fn take_diagnostics(&self) -> Vec<String> {
        std::mem::take(&mut *self.diagnostics.borrow_mut())
    }
    pub fn collect_garbage(&self) -> PortResult<()> {
        self.realm
            .as_ref()
            .ok_or(PortError::Closed)?
            .runtime
            .run_gc();
        Ok(())
    }
    /// Never export the bridge to author code. Trusted, in-crate integrations
    /// install a scoped function or execute a module through this boundary.
    pub(crate) fn turn<T>(
        &self,
        run: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<T>,
    ) -> PortResult<T> {
        let realm = self.realm.as_ref().ok_or(PortError::Closed)?;
        if self
            .document
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .identity()
            != self.id
        {
            return Err(PortError::Stale);
        }
        let _turn = realm.budget.enter();
        realm.context.with(|ctx| {
            let result = run(&ctx).catch(&ctx).map_err(exception);
            let jobs = scheduler::checkpoint(&ctx);
            result.and_then(|value| jobs.map(|_| value))
        })
    }
    pub fn eval<T: for<'js> FromJs<'js>>(&self, source: &str) -> PortResult<T> {
        self.eval_at(source, "document.js")
    }
    pub fn eval_at<T: for<'js> FromJs<'js>>(&self, source: &str, filename: &str) -> PortResult<T> {
        self.turn(|ctx| {
            let mut options = EvalOptions::default();
            options.strict = false;
            options.filename = Some(filename.into());
            ctx.eval_with_options(source, options)
        })
    }
    pub fn execute(&self, source: &str) -> PortResult<()> {
        self.eval(source)
    }
    /// Returns whether the default action may run. Resolve the hit in Rust
    /// before entering JS, then release the document borrow for reentrant writes.
    pub fn click(&self, tap: Tap) -> PortResult<bool> {
        let realm = self.realm.as_ref().ok_or(PortError::Closed)?;
        if tap.surface_id != self.id.surface || tap.generation != self.id.generation {
            return Err(PortError::Stale);
        }
        if !tap.x.is_finite() || !tap.y.is_finite() {
            return Err(PortError::Invalid);
        }
        let path = self
            .document
            .try_borrow()
            .map_err(|_| PortError::Busy)?
            .click(tap)?;
        self.turn(|ctx| {
            let deliver = realm.dispatch.clone().restore(ctx)?;
            deliver.call((
                path.nodes,
                path.listeners.into_iter().map(|l| l.id).collect::<Vec<_>>(),
                tap.x,
                tap.y,
                tap.monotonic_ns as f64 / 1e6,
            ))
        })
    }
    pub fn close(&mut self) -> PortResult<()> {
        if self.realm.is_none() {
            return Ok(());
        }
        let mut doc = self
            .document
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?;
        self.realm.take();
        if doc.identity() == self.id {
            doc.close();
        }
        Ok(())
    }
}
impl Drop for Vm {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
