//! Use QuickJS's own parser for static requests, including escaped
//! specifiers, re-exports and multiline syntax. Compilation runs in a
//! disposable, budgeted context with no DOM, I/O or evaluation entry point.
use crate::{contract::*, scheduler::TurnBudget};
use rquickjs::{
    CatchResultExt, CaughtError, Context, Ctx, Error, Module, Result as JsResult, Runtime,
    loader::{ImportAttributes, Loader, Resolver},
    module::Declared,
};
use std::{cell::RefCell, rc::Rc, time::Duration};

#[derive(Clone, Default)]
struct Requests(Rc<RefCell<Vec<String>>>);
impl Resolver for Requests {
    fn resolve<'js>(
        &mut self,
        _: &Ctx<'js>,
        base: &str,
        name: &str,
        attrs: Option<ImportAttributes<'js>>,
    ) -> JsResult<String> {
        let mut list = self.0.borrow_mut();
        if list.len() >= 4096 || attrs.is_some_and(|attrs| attrs.keys().next().is_some()) {
            return Err(Error::new_resolving(base, name));
        }
        list.push(name.to_string());
        Ok(format!("source-{}", list.len()))
    }
}
struct Empty;
impl Loader for Empty {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _: Option<ImportAttributes<'js>>,
    ) -> JsResult<Module<'js, Declared>> {
        Module::declare(ctx.clone(), name, "")
    }
}
/// None denotes a JS syntax error. The byte fetch succeeded, so register
/// the original text and let the owning realm report the real exception.
pub(super) fn dependencies(source: &str) -> PortResult<Option<Vec<String>>> {
    if source.len() > 16 << 20 {
        return Err(PortError::Quota);
    }
    let map_error = |error: rquickjs::Error| PortError::Exception(error.to_string());
    let runtime = Runtime::new().map_err(map_error)?;
    runtime.set_memory_limit(64 << 20);
    runtime.set_max_stack_size(384 << 10);
    let budget = TurnBudget::install(&runtime, Duration::from_secs(2));
    let _turn = budget.enter();
    let requests = Requests::default();
    runtime.set_loader(requests.clone(), Empty);
    let context = Context::full(&runtime).map_err(map_error)?;
    context.with(
        |ctx| match Module::declare(ctx.clone(), "entry", source).catch(&ctx) {
            Ok(_) => Ok(Some(std::mem::take(&mut *requests.0.borrow_mut()))),
            Err(CaughtError::Exception(error))
                if matches!(
                    error.as_object().get::<_, String>("name").as_deref(),
                    Ok("SyntaxError")
                ) =>
            {
                Ok(None)
            }
            Err(error) => Err(PortError::Exception(error.to_string())),
        },
    )
}

#[test]
fn static_requests_come_from_compile_only_and_do_not_execute() {
    let deps = dependencies(
        r#"
        // import "ignored"
        const lit = 'export * from "decoy"';
        const rx = /import [^x]/g;
        import {answer as value} from "\u006ceaf";
        export {answer} from "./second.mjs";
        export * from "./third.mjs";
        await import("./not-static.mjs");
        throw Error("never evaluate this");
    "#,
    )
    .unwrap()
    .unwrap();
    assert_eq!(deps, ["leaf", "./second.mjs", "./third.mjs"]);
    assert!(dependencies("import {broken").unwrap().is_none());
}
