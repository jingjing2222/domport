//! Immutable QuickJS programs for the built-in bindings. Only the compiler
//! output is reused. Each realm evaluates its own copy with its own globals.
use rquickjs::{Ctx, Error, FromJs, Function, Result, Value, qjs};
use std::{ffi::CStr, sync::OnceLock};

pub(crate) struct Builtin {
    source: &'static CStr,
    // Never exported, persisted, or populated from app or network bytes.
    program: OnceLock<Box<[u8]>>,
}

// Each call site has its own slot, even when the calling code is generic.
// concat! accepts only literals and compile-time includes.
macro_rules! source {
    ($js:expr) => {{
        static SCRIPT: $crate::vm::builtin::Builtin = $crate::vm::builtin::Builtin::new(
            match ::std::ffi::CStr::from_bytes_with_nul(concat!($js, "\0").as_bytes()) {
                Ok(source) => source,
                Err(_) => panic!("built-in JavaScript contains NUL"),
            },
        );
        &SCRIPT
    }};
}
pub(crate) use source;

impl Builtin {
    pub(crate) const fn new(source: &'static CStr) -> Self {
        Self {
            source,
            program: OnceLock::new(),
        }
    }

    // The returned function object and the execution result always live
    // entirely within ctx. No QuickJS handles are shared across runtimes.
    pub(crate) fn instantiate<'js>(&self, ctx: &Ctx<'js>) -> Result<Function<'js>> {
        let raw = ctx.as_raw().as_ptr();
        let program = if let Some(bytes) = self.program.get() {
            // SAFETY: This private slot only receives JS_WriteObject output
            // for the same static source and QuickJS binary in this process.
            // No ROM_DATA flag: QuickJS creates an owned copy in this context.
            unsafe {
                qjs::JS_ReadObject(
                    raw,
                    bytes.as_ptr(),
                    bytes.len() as _,
                    qjs::JS_READ_OBJ_BYTECODE as i32,
                )
            }
        } else {
            let flags = qjs::JS_EVAL_TYPE_GLOBAL
                | qjs::JS_EVAL_FLAG_STRICT
                | qjs::JS_EVAL_FLAG_COMPILE_ONLY;
            // SAFETY: both C strings are static. As in Ctx::eval, the
            // source byte length does not include the trailing NUL.
            let compiled = unsafe {
                qjs::JS_Eval(
                    raw,
                    self.source.as_ptr(),
                    self.source.to_bytes().len() as _,
                    c"eval_script".as_ptr(),
                    flags as i32,
                )
            };
            // SAFETY: QuickJS returned the owned program or an exception.
            if unsafe { qjs::JS_IsException(compiled) } {
                return Err(Error::Exception);
            }
            let mut len = 0;
            // SAFETY: JS_WriteObject borrows compiled without consuming it.
            let data = unsafe {
                qjs::JS_WriteObject(raw, &mut len, compiled, qjs::JS_WRITE_OBJ_BYTECODE as i32)
            };
            if data.is_null() {
                // SAFETY: on failure we still own the original program.
                unsafe { qjs::JS_FreeValue(raw, compiled) };
                return Err(Error::Exception);
            }
            // SAFETY: data points to len bytes allocated by this context.
            // Copy them before returning the buffer to the same allocator.
            let bytes = unsafe { std::slice::from_raw_parts(data, len as usize) }.into();
            unsafe { qjs::js_free(raw, data.cast()) };
            // Concurrent first loads may compile the same built-in in
            // separate runtimes. Only one immutable buffer survives.
            let _ = self.program.set(bytes);
            compiled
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
        let program = source!(
            r#"(() => {
            let calls = 0
            return function () {
                if (this !== undefined) return -1
                globalThis.seen = (globalThis.seen || 0) + 1
                return ++calls * 10 + globalThis.seen
            }
        })()"#
        );
        for n in 0..3 {
            fresh(|ctx| {
                let first = program.instantiate(ctx).unwrap();
                assert_eq!(first.call::<_, i32>(()).unwrap(), 11);
                assert_eq!(first.call::<_, i32>(()).unwrap(), 22);
                let second = program.instantiate(ctx).unwrap();
                assert_eq!(second.call::<_, i32>(()).unwrap(), 13);
                ctx.eval::<(), _>("globalThis.seen = 1000").unwrap();
            });
            assert!(
                program.program.get().is_some(),
                "not published after run {n}"
            );
        }
    }

    #[test]
    fn compiler_and_execution_exceptions_stay_in_their_own_context() {
        let syntax = source!("(() => {");
        let dependent = source!("if (!globalThis.allow) throw Error('locked'); (() => 47)");
        for _ in 0..2 {
            fresh(|ctx| {
                assert!(matches!(syntax.instantiate(ctx), Err(Error::Exception)));
                assert!(ctx.catch().is_error());
                assert!(syntax.program.get().is_none());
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
        let first = source!("(() => globalThis.marker + 1)");
        let other = source!("(() => globalThis.marker + 2)");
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
