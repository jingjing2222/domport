//! Compiled only by the standards executable. Do not expose the VM context,
//! native callbacks or paths to the tests being measured.
use crate::{contract::*, vm::Vm};
use domport_core::dom::Document;
use rquickjs::{Ctx, Error, Module, Value};

fn expected_exception(ctx: &Ctx<'_>, error: Error, name: &str) -> rquickjs::Result<bool> {
    if !error.is_exception() {
        return Err(error);
    }
    let thrown = ctx.catch();
    let Some(value) = thrown.as_object() else {
        return Ok(false);
    };
    let actual: Value = value.get("constructor")?;
    let expected: Value = ctx.globals().get(name)?;
    Ok(expected.is_function() && actual == expected)
}

/// Compare the actual exception constructor in the test realm. Parsing
/// must fail before linking for parse negatives. A link error cannot
/// satisfy a run-time negative even when the error class happens to agree.
pub fn negative_module(
    vm: &Vm<Document>,
    url: &str,
    source: &str,
    phase: &str,
    class: &str,
) -> PortResult<bool> {
    vm.turn(|ctx| {
        let declared = match Module::declare(ctx.clone(), url, source) {
            Ok(module) => module,
            Err(e) if phase == "parse" => return expected_exception(ctx, e, class),
            Err(e) => return Err(e),
        };
        if phase != "runtime" {
            return Ok(false);
        }
        let (_module, promise) = declared.eval()?;
        match promise.finish::<()>() {
            Ok(()) => Ok(false),
            Err(e) => expected_exception(ctx, e, class),
        }
    })
}
