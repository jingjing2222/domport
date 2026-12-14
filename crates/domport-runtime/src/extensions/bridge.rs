//! A lexical binding carries exactly one generated key. QuickJS owns the
//! resolver table and drops all its JS values before destroying the runtime.
use super::{
    generated::{self, METHODS, MethodKey, Schema, Value},
    registry::{Outcome, Registry},
};
use crate::contract::{NativeResult, RequestId};
use rquickjs::{
    Ctx, Exception, Function, JsLifetime, Object, Promise, Result as JsResult, Undefined,
    Value as JsValue,
    function::{Args, Rest},
};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    rc::{Rc, Weak},
};

#[derive(Default, JsLifetime)]
struct Resolvers<'js>(RefCell<BTreeMap<RequestId, Function<'js>>>);

fn object<'js>(ctx: &Ctx<'js>, result: Outcome) -> JsResult<Object<'js>> {
    // Promise resolution checks "then". Never consult Object.prototype here.
    let value = Object::new_proto(ctx.clone(), None)?;
    match result {
        Outcome::Ok(data) => {
            value.set("status", "ok")?;
            match data {
                Value::Void => value.set("value", Undefined)?,
                Value::String(s) => value.set("value", s)?,
                _ => return Err(Exception::throw_type(ctx, "Invalid native result")),
            }
        }
        Outcome::Unsupported | Outcome::Incompatible => {
            value.set("status", "unavailable")?;
            value.set(
                "reason",
                if result == Outcome::Unsupported {
                    "unsupported"
                } else {
                    "incompatible"
                },
            )?;
        }
        Outcome::PolicyDenied | Outcome::PermissionDenied => {
            value.set("status", "denied")?;
            value.set(
                "reason",
                if result == Outcome::PolicyDenied {
                    "policy"
                } else {
                    "permission"
                },
            )?;
        }
        Outcome::Cancelled => value.set("status", "cancelled")?,
        Outcome::Failed(code) => {
            value.set("status", "failed")?;
            value.set("code", code)?;
        }
    }
    Ok(value)
}

/// The v1 UI transport has two payloads. A void return is empty and a string
/// is length-delimited UTF-8. Reject malformed data and redact error details.
pub(super) fn decode(schema: &Schema, result: NativeResult<Vec<u8>>) -> Outcome {
    let invalid = || Outcome::Failed("domport.invalid_result".into());
    match result {
        NativeResult::Ok(bytes) => {
            let data = match schema {
                Schema::Void if bytes.is_empty() => Value::Void,
                Schema::String => match String::from_utf8(bytes) {
                    Ok(s) => Value::String(s),
                    Err(_) => return invalid(),
                },
                _ => return invalid(),
            };
            if schema.accepts(&data) {
                Outcome::Ok(data)
            } else {
                invalid()
            }
        }
        NativeResult::Unsupported => Outcome::Unsupported,
        NativeResult::Incompatible => Outcome::Incompatible,
        NativeResult::PolicyDenied => Outcome::PolicyDenied,
        NativeResult::PermissionDenied => Outcome::PermissionDenied,
        NativeResult::Cancelled => Outcome::Cancelled,
        NativeResult::Failed(code)
            if code.len() <= 96
                && code.starts_with(|c: char| c.is_ascii_alphabetic())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) =>
        {
            Outcome::Failed(code)
        }
        NativeResult::Failed(_) => invalid(),
    }
}

fn grant<'js>(
    ctx: &Ctx<'js>,
    registry: Weak<RefCell<Registry>>,
    key: MethodKey,
) -> JsResult<Function<'js>> {
    let state = registry.clone();
    let invoke = Function::new(
        ctx.clone(),
        move |cx: Ctx<'js>, args: Rest<JsValue<'js>>| -> JsResult<Promise<'js>> {
            if !args.0.is_empty() {
                return Err(Exception::throw_type(&cx, "Invalid native arguments"));
            }
            let (promise, resolve, _) = cx.promise()?;
            let request = match state.upgrade() {
                None => Err(Outcome::Cancelled),
                Some(registry) => generated::dispatch(&mut *registry.borrow_mut(), key, &[])
                    .ok_or_else(|| Exception::throw_type(&cx, "Invalid native method"))?,
            };
            match request {
                Ok(id) => {
                    let callbacks = cx
                        .userdata::<Resolvers>()
                        .ok_or_else(|| Exception::throw_message(&cx, "Missing resolver table"))?;
                    callbacks.0.borrow_mut().insert(id, resolve);
                }
                Err(result) => resolve.call::<_, ()>((object(&cx, result)?,))?,
            }
            Ok(promise)
        },
    )?;
    invoke.set(
        "isSupported",
        Function::new(ctx.clone(), move || {
            registry.upgrade().is_some_and(|state| {
                let registry = state.borrow();
                !registry.closed
                    && registry
                        .grants
                        .get(&key)
                        .is_some_and(|grant| grant.compatible)
            })
        })?,
    )?;
    Ok(invoke)
}

/// Only the generated identifier is compiled here. Author bytes never enter
/// this setup string. The temporary property exists solely on the pristine
/// realm during first_turn, and is removed before any parser or script runs.
/// A lexical binding is visible in later classic and module scripts without
/// publishing a method or a dispatcher on the window object.
pub(super) fn install<'js>(ctx: &Ctx<'js>, registry: &Rc<RefCell<Registry>>) -> JsResult<()> {
    ctx.store_userdata(Resolvers::default())
        .map_err(|_| Exception::throw_message(ctx, "Cannot install resolver table"))?;
    let window = ctx.globals();
    const TEMP: &str = "__dp_install_method";
    if window.contains_key(TEMP)? {
        return Err(Exception::throw_message(ctx, "Method setup unavailable"));
    }
    for method in METHODS {
        if !registry.borrow().grants.contains_key(&method.key) {
            continue;
        }
        let handle = grant(ctx, Rc::downgrade(registry), method.key)?;
        window.set(TEMP, handle)?;
        let installed: JsResult<()> =
            ctx.eval(format!("const {} = globalThis.{TEMP};", method.slot));
        window.remove(TEMP)?;
        installed?;
    }
    Ok(())
}

pub(super) fn run<'js>(
    ctx: &Ctx<'js>,
    registry: &Rc<RefCell<Registry>>,
    script: &str,
) -> JsResult<()> {
    ctx.store_userdata(Resolvers::default())
        .map_err(|_| Exception::throw_message(ctx, "Cannot install resolver table"))?;
    // Function takes the body as a separate argument. A script can neither
    // supply parameter names nor escape through a concatenated wrapper.
    let constructor: Function = ctx.globals().get("Function")?;
    let mut parameters = Args::new(ctx.clone(), METHODS.len() + 1);
    let mut bindings = Args::new(ctx.clone(), METHODS.len());
    for method in METHODS {
        parameters.push_arg(method.slot)?;
        if registry.borrow().grants.contains_key(&method.key) {
            bindings.push_arg(grant(ctx, Rc::downgrade(registry), method.key)?)?;
        } else {
            bindings.push_arg(Undefined)?;
        }
    }
    parameters.push_arg(format!("\"use strict\";\n{script}\n"))?;
    let body: Function = constructor.call_arg(parameters)?;
    body.call_arg(bindings)
}

pub(super) fn resolve(ctx: &Ctx<'_>, request: RequestId, result: Outcome) -> JsResult<()> {
    let resolve = ctx
        .userdata::<Resolvers>()
        .and_then(|table| table.0.borrow_mut().remove(&request))
        .ok_or_else(|| Exception::throw_message(ctx, "Missing native request"))?;
    resolve.call((object(ctx, result)?,))
}

pub(super) fn clear(ctx: &Ctx<'_>) -> JsResult<()> {
    ctx.remove_userdata::<Resolvers>()
        .map_err(|_| Exception::throw_message(ctx, "Resolver table busy"))?;
    Ok(())
}
