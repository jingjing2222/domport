//! QuickJS-ng gives the embedder an owned dynamic-import token. Keep that
//! value inside its originating realm. Only numeric tickets and UTF-8 names
//! cross the fetch boundary. The VM drains unfinished tokens on revocation.
use crate::{contract::*, vm::Vm};
use domport_core::dom::Document;
use rquickjs::{Ctx, Exception, JsLifetime, Module, Value, qjs};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, VecDeque},
    ffi::{CStr, c_char, c_void},
    panic::{AssertUnwindSafe, catch_unwind},
    ptr::{self, NonNull},
    rc::Rc,
};

pub(super) type Requests = Rc<RefCell<VecDeque<(u64, String, String)>>>;

#[derive(JsLifetime)]
struct Imports<'js> {
    next: Cell<u64>,
    queue: Requests,
    tokens: RefCell<BTreeMap<u64, Value<'js>>>,
}

pub(super) fn install(vm: &Vm<Document>) -> PortResult<Requests> {
    let requests = Requests::default();
    vm.turn(|ctx| {
        if ctx.userdata::<Imports>().is_some() {
            return Err(Exception::throw_message(
                ctx,
                "Module scheduler already bound",
            ));
        }
        ctx.store_userdata(Imports {
            next: Cell::new(0),
            queue: requests.clone(),
            tokens: RefCell::default(),
        })
        .map_err(|_| Exception::throw_message(ctx, "Busy module scheduler"))?;
        // SAFETY: the runtime stays locked for the complete turn. No Rust
        // pointer escapes it, and this callback only uses context userdata.
        unsafe {
            qjs::JS_SetDynamicImportFunc(
                qjs::JS_GetRuntime(ctx.as_raw().as_ptr()),
                Some(capture),
                ptr::null_mut(),
            )
        };
        Ok(())
    })?;
    Ok(requests)
}

unsafe extern "C" fn capture(
    raw: *mut qjs::JSContext,
    base: *const c_char,
    name: *const c_char,
    token: qjs::JSValue,
    attributes: qjs::JSValue,
    _: *mut c_void,
) {
    let result = catch_unwind(AssertUnwindSafe(|| -> Option<()> {
        // SAFETY: QuickJS invokes this callback from its microtask queue
        // under the runtime lock. Its names and attributes are borrowed for
        // this call. All copies of JS values remain inside the same runtime.
        let (ctx, base, name) = unsafe {
            if base.is_null() || name.is_null() || !qjs::JS_IsUndefined(attributes) {
                return None;
            }
            (
                Ctx::from_raw(NonNull::new(raw)?),
                CStr::from_ptr(base).to_str().ok()?.to_owned(),
                CStr::from_ptr(name).to_str().ok()?.to_owned(),
            )
        };
        let table = ctx.userdata::<Imports>()?;
        let mut queue = table.queue.try_borrow_mut().ok()?;
        let mut tokens = table.tokens.try_borrow_mut().ok()?;
        if tokens.len() >= 1024 || base.len() > 65536 || name.len() > 65536 {
            return None;
        }
        let id = table.next.get().checked_add(1)?;
        table.next.set(id);
        // SAFETY: duplicate the callback's owned reference so that a failed
        // registration can still return the original token to QuickJS.
        let value = unsafe { Value::from_raw(ctx.clone(), qjs::JS_DupValue(raw, token)) };
        tokens.insert(id, value);
        queue.push_back((id, base, name));
        Some(())
    }));
    // SAFETY: the caller passes ownership of exactly one token. Either the
    // queued duplicate now owns it, or Finish consumes it immediately.
    unsafe {
        if matches!(result, Ok(Some(()))) {
            qjs::JS_FreeValue(raw, token)
        } else {
            let failed = qjs::JS_ThrowTypeError(raw, c"Dynamic import unavailable".as_ptr());
            qjs::JS_FinishDynamicImport(raw, token, failed, qjs::JS_GetException(raw));
        }
    }
}

/// Schedule promise settlement for a graph checked by the normal script
/// loader. Failure rejects import() without throwing out of the caller.
pub(super) fn finish(vm: &Vm<Document>, id: u64, url: Option<&str>) -> PortResult<()> {
    let found = vm.turn(|ctx| {
        let token = ctx
            .userdata::<Imports>()
            .and_then(|table| table.tokens.borrow_mut().remove(&id));
        let Some(token) = token else { return Ok(false) };
        let raw = ctx.as_raw().as_ptr();
        let promise = match url {
            Some(target) => Module::import(ctx, target),
            None => Err(Exception::throw_type(
                ctx,
                "Failed to fetch dynamically imported module",
            )),
        };
        // SAFETY: JS_FinishDynamicImport takes ownership of the token,
        // promise and exception. The Rust wrappers retain their own copies.
        let status = unsafe {
            let (value, error) = match promise {
                Ok(promise) => (qjs::JS_DupValue(raw, promise.as_raw()), qjs::JS_UNDEFINED),
                Err(_) => (qjs::JS_EXCEPTION, qjs::JS_GetException(raw)),
            };
            qjs::JS_FinishDynamicImport(raw, qjs::JS_DupValue(raw, token.as_raw()), value, error)
        };
        if status < 0 {
            return Err(rquickjs::Error::Exception);
        }
        Ok(true)
    })?;
    if found { Ok(()) } else { Err(PortError::Stale) }
}

/// Called only while tearing down the owning realm. Finish each retained
/// token, but never drain the retired generation's author job queue.
pub(crate) fn shutdown(ctx: &Ctx<'_>) {
    if let Ok(Some(table)) = ctx.remove_userdata::<Imports>() {
        let raw = ctx.as_raw().as_ptr();
        // SAFETY: revoke holds the runtime lock, no author stack is live,
        // and all pending values below belong to this exact context.
        unsafe {
            qjs::JS_SetDynamicImportFunc(qjs::JS_GetRuntime(raw), None, ptr::null_mut());
            for token in table.tokens.into_inner().into_values() {
                qjs::JS_FinishDynamicImport(
                    raw,
                    qjs::JS_DupValue(raw, token.as_raw()),
                    qjs::JS_EXCEPTION,
                    qjs::JS_UNDEFINED,
                );
            }
        }
    }
}
