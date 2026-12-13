//! Build-time compiled installers. The private field prevents callers from
//! supplying app code, network bytes or previously persisted bytecode.
use rquickjs::{Ctx, Error, FromJs, Function, Result, Value, qjs};

pub(crate) struct Builtin(&'static [u8]);

macro_rules! embedded {
    ($name:literal) => {
        Builtin(include_bytes!(concat!(env!("OUT_DIR"), "/", $name)))
    };
}

pub(crate) static DOM: Builtin = embedded!("dom.qbc");
pub(crate) static IDL: Builtin = embedded!("idl.qbc");
pub(crate) static BINDINGS: Builtin = embedded!("bindings.qbc");
pub(crate) static INSTALLERS: &[Builtin] = include!(concat!(env!("OUT_DIR"), "/installers.rs"));

impl Builtin {
    pub(crate) fn instantiate<'js>(&self, ctx: &Ctx<'js>) -> Result<Function<'js>> {
        let raw = ctx.as_raw().as_ptr();
        // SAFETY: our build script is the only producer. It uses the same
        // exact pinned QuickJS release and byte order. Without ROM_DATA
        // QuickJS owns a separate copy of the program in every context.
        let program = unsafe {
            qjs::JS_ReadObject(
                raw,
                self.0.as_ptr(),
                self.0.len() as _,
                qjs::JS_READ_OBJ_BYTECODE as i32,
            )
        };
        // SAFETY: a failed read has no program to consume. Otherwise this
        // is an owned global script, and JS_EvalFunction takes ownership.
        if unsafe { qjs::JS_IsException(program) } {
            return Err(Error::Exception);
        }
        let result = unsafe { qjs::JS_EvalFunction(raw, program) };
        // SAFETY: this value belongs to ctx and is transferred exactly once.
        let value = unsafe { Value::from_raw(ctx.clone(), result) };
        if value.is_exception() {
            return Err(Error::Exception);
        }
        Function::from_js(ctx, value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rquickjs::{Context, Runtime};

    fn fresh(test: impl for<'js> FnOnce(&Ctx<'js>)) {
        let runtime = Runtime::new().unwrap();
        let context = Context::full(&runtime).unwrap();
        context.with(|ctx| test(&ctx));
        runtime.run_gc();
    }

    #[test]
    fn cached_code_is_strict_and_instantiates_fresh_closures_and_globals() {
        let program = embedded!("closure.qbc");
        for _ in 0..3 {
            fresh(|ctx| {
                let first = program.instantiate(ctx).unwrap();
                assert_eq!(first.call::<_, i32>(()).unwrap(), 11);
                assert_eq!(first.call::<_, i32>(()).unwrap(), 22);
                let second = program.instantiate(ctx).unwrap();
                assert_eq!(second.call::<_, i32>(()).unwrap(), 13);
                ctx.eval::<(), _>("globalThis.seen = 1000").unwrap();
            });
        }
    }

    #[test]
    fn execution_exceptions_stay_in_their_own_context() {
        let dependent = embedded!("guard.qbc");
        for _ in 0..2 {
            fresh(|ctx| {
                assert!(matches!(dependent.instantiate(ctx), Err(Error::Exception)));
                assert!(ctx.catch().is_error());
                ctx.globals().set("allow", true).unwrap();
                let f = dependent.instantiate(ctx).unwrap();
                assert_eq!(f.call::<_, i32>(()).unwrap(), 47);
            });
        }
    }

    #[test]
    fn distinct_installers_survive_concurrent_first_use_without_mixing_realms() {
        let first = &embedded!("one.qbc");
        let other = &embedded!("two.qbc");
        let wait = std::sync::Barrier::new(4);
        std::thread::scope(|threads| {
            for marker in [10, 20, 30, 40] {
                let wait = &wait;
                threads.spawn(move || {
                    wait.wait();
                    fresh(|ctx| {
                        ctx.globals().set("marker", marker).unwrap();
                        for _ in 0..2 {
                            for (script, add) in [(first, 1), (other, 2)] {
                                let f = script.instantiate(ctx).unwrap();
                                assert_eq!(f.call::<_, i32>(()).unwrap(), marker + add);
                            }
                        }
                    });
                });
            }
        });
    }
}
