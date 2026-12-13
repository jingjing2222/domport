//! One thread-confined QuickJS runtime, context and wrapper cache per document.
//! Values held by Rust are dropped before their runtime, including on errors.
pub(crate) mod builtin;
use crate::{
    bindings,
    contract::*,
    policy::{Budget, Quotas},
    scheduler::{self, TurnBudget},
};
use rquickjs::{
    CatchResultExt, Context, Ctx, FromJs, Function, Persistent, Runtime, context::EvalOptions,
};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    time::Duration,
};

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
            // The production React DOM layout effect fixture crosses 480 KiB
            // with debug QuickJS on arm64. Keep a bounded JS stack and use
            // larger host document threads for Rust, text and adapter frames.
            stack_bytes: 768 * 1024,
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
pub struct Vm<D: DocumentPort + 'static> {
    realm: RefCell<Option<Realm>>,
    revoked: Cell<bool>,
    suspended: Cell<bool>,
    entered: Cell<bool>,
    pub(crate) web: crate::web::State,
    document: Rc<RefCell<D>>,
    id: DocumentId,
    diagnostics: Rc<RefCell<Vec<String>>>,
    reads: Rc<Cell<Option<bindings::WidthRead>>>,
}
fn exception(error: impl std::fmt::Display) -> PortError {
    PortError::Exception(error.to_string())
}

impl<D: DocumentPort + 'static> Vm<D> {
    pub fn new(document: D) -> PortResult<Self> {
        Self::with_limits(document, Limits::default())
    }
    pub fn with_limits(document: D, limits: Limits) -> PortResult<Self> {
        Self::with_budget(document, limits, Budget::new(Quotas::default()))
    }
    pub(crate) fn with_budget(document: D, limits: Limits, resources: Budget) -> PortResult<Self> {
        let id = document.identity();
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record("vm", id.generation, id.surface, None);
        let document = Rc::new(RefCell::new(document));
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
        let web = crate::web::State::new(&runtime, resources);
        let context = Context::full(&runtime).map_err(exception)?;
        let diagnostics = Rc::new(RefCell::new(vec![]));
        let reads = Rc::new(Cell::new(None));
        let dispatch = context.with(|ctx| {
            let f = bindings::install(
                &ctx,
                document.clone(),
                &web,
                diagnostics.clone(),
                reads.clone(),
            )
            .catch(&ctx)
            .map_err(exception)?;
            Ok::<_, PortError>(Persistent::save(&ctx, f))
        })?;
        let budget = TurnBudget::install(&runtime, limits.turn_timeout);
        Ok(Self {
            revoked: Cell::new(false),
            suspended: Cell::new(false),
            entered: Cell::new(false),
            web,
            realm: RefCell::new(Some(Realm {
                dispatch,
                context,
                runtime,
                budget,
            })),
            document,
            id,
            diagnostics,
            reads,
        })
    }
    pub fn identity(&self) -> DocumentId {
        self.id
    }
    pub fn last_width_read(&self) -> PortResult<Option<bindings::WidthRead>> {
        if self.suspended.get() {
            return Err(PortError::Stale);
        }
        if self.revoked.get() {
            return Err(PortError::Closed);
        }
        Ok(self.reads.get())
    }
    pub fn take_diagnostics(&self) -> Vec<String> {
        std::mem::take(&mut *self.diagnostics.borrow_mut())
    }
    pub fn collect_garbage(&self) -> PortResult<()> {
        self.in_realm(|realm| {
            realm.runtime.run_gc();
            Ok(())
        })
    }
    // QuickJS must never be locked recursively. Nested script work runs
    // inside the current Ctx, without entering another top-level turn.
    fn in_realm<T>(&self, run: impl FnOnce(&Realm) -> PortResult<T>) -> PortResult<T> {
        if self.suspended.get() {
            return Err(PortError::Stale);
        }
        if self.revoked.get() {
            return Err(PortError::Closed);
        }
        let result = {
            let realm = self.realm.try_borrow_mut().map_err(|_| PortError::Busy)?;
            run(realm.as_ref().ok_or(PortError::Closed)?)
        };
        if self.revoked.get() {
            self.revoke();
            return Err(PortError::Closed);
        }
        result
    }
    /// Only a pristine realm may receive lexical host grants. A failed script
    /// can already have run arbitrary code, so it consumes its first turn too.
    pub(crate) fn first_turn<T>(
        &self,
        run: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<T>,
    ) -> PortResult<T> {
        if self.entered.get() {
            return Err(PortError::Denied);
        }
        self.turn(run)
    }
    /// Never export the bridge to author code. Trusted, in-crate integrations
    /// install a scoped function or execute a module through this boundary.
    pub(crate) fn turn<T>(
        &self,
        run: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<T>,
    ) -> PortResult<T> {
        self.in_realm(|realm| {
            if self
                .document
                .try_borrow()
                .map_err(|_| PortError::Busy)?
                .identity()
                != self.id
            {
                return Err(PortError::Stale);
            }
            self.entered.set(true);
            let _turn = realm.budget.enter();
            realm.context.with(|ctx| {
                let result = crate::web::collect(&ctx)
                    .and_then(|_| run(&ctx))
                    .catch(&ctx)
                    .map_err(exception);
                let jobs = scheduler::checkpoint(&ctx);
                result.and_then(|value| jobs.map(|_| value))
            })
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
        self.click_path(path, tap)
    }
    pub(crate) fn click_path(&self, path: EventPath, tap: Tap) -> PortResult<bool> {
        let dispatch = self.in_realm(|realm| Ok(realm.dispatch.clone()))?;
        self.turn(|ctx| {
            let deliver = dispatch.restore(ctx)?;
            deliver.call((
                path.nodes,
                tap.x,
                tap.y,
                self.event_timestamp_ms(tap.monotonic_ns),
            ))
        })
    }
    /// Keep the RefCell and its guards private. The caller cannot retain a
    /// borrow past this call, including when the VM is about to be dropped.
    pub fn with_document<T>(&self, access: impl FnOnce(&mut D) -> PortResult<T>) -> PortResult<T> {
        if self.suspended.get() {
            return Err(PortError::Stale);
        }
        if self.revoked.get() {
            return Err(PortError::Closed);
        }
        let mut document = self
            .document
            .try_borrow_mut()
            .map_err(|_| PortError::Busy)?;
        if document.identity() != self.id {
            return Err(PortError::Stale);
        }
        let result = access(&mut document);
        drop(document);
        if self.revoked.get() {
            self.revoke();
            return Err(PortError::Closed);
        }
        result
    }
    /// Stop entry before running any external disposers. Persistent JS
    /// values can still be dropped while their runtime is alive.
    pub(crate) fn mark_revoked(&self) {
        self.revoked.set(true);
    }
    pub(crate) fn suspend(&self, value: bool) -> PortResult<()> {
        if self.revoked.get() {
            return Err(PortError::Closed);
        }
        self.suspended.set(value);
        Ok(())
    }
    /// If an engine callback is still borrowing the VM, finish teardown on
    /// its return. Closing an already-closed VM is idempotent.
    pub(crate) fn revoke(&self) {
        self.mark_revoked();
        if let (Ok(mut realm), Ok(mut document)) =
            (self.realm.try_borrow_mut(), self.document.try_borrow_mut())
            && let Some(closing) = realm.take()
        {
            closing.context.with(|ctx| crate::scripts::shutdown(&ctx));
            drop(closing);
            document.close();
        }
    }
    pub fn close(&mut self) {
        self.revoke();
    }
}
impl<D: DocumentPort + 'static> Drop for Vm<D> {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::doubles::DocumentDouble;

    #[test]
    fn ports_without_native_mutation_journals_keep_and_retire_wrappers() -> PortResult<()> {
        let vm = Vm::new(DocumentDouble::default())?;
        vm.execute(
            r#"
          let seen = 0
          const survivor = (() => {
            const child = document.body.appendChild(document.createElement('button'))
            child.saved = 42
            child.addEventListener('click', () => { seen += child.saved })
            return new WeakRef(child)
          })()
        "#,
        )?;
        vm.collect_garbage()?;
        assert!(vm.eval::<bool>("survivor.deref() === document.body.firstChild")?);
        vm.execute("document.body.firstChild.dispatchEvent(new Event('click'))")?;
        assert_eq!(vm.eval::<i32>("seen")?, 42);
        vm.execute("document.body.firstChild.remove()")?;
        vm.collect_garbage()?;
        assert!(vm.eval::<bool>("survivor.deref() === undefined")?);
        Ok(())
    }

    #[test]
    fn drop_always_closes_the_document_and_releases_handlers() -> PortResult<()> {
        for _ in 0..32 {
            let vm = Vm::new(DocumentDouble::default())?;
            vm.execute("document.body.addEventListener('click', ()=>document.body.firstChild)")?;
            vm.collect_garbage()?;
            // Only this private unit test can observe the allocation after Drop.
            let document = vm.document.clone();
            assert_eq!(document.borrow().listeners.len(), 1);
            drop(vm);
            assert!(document.borrow().closed);
            assert!(document.borrow().listeners.is_empty());
            assert_eq!(Rc::strong_count(&document), 1);
        }
        Ok(())
    }
}
