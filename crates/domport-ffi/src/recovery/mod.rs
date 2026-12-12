//! Trusted host diagnostics on the registered surface owner thread.
use crate::{
    abi::*,
    buffers,
    surface::{self, guard, guarded_status, with_surface},
};
use domport_runtime::{
    contract::{DocumentId, LaunchSignal, PortError, PortResult},
    recovery::{LaunchTicket, Recovery},
};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

struct Observer(DpRecoveryObserver);
impl Drop for Observer {
    fn drop(&mut self) {
        if let Some(release) = self.0.release {
            // SAFETY: successful registration transfers one context reference.
            unsafe { release(self.0.context) }
        }
    }
}
#[derive(Default)]
struct Slot {
    observer: Option<Rc<Observer>>,
    apps: BTreeMap<String, Rc<Recovery>>,
}
thread_local! {
    static HOSTS:RefCell<BTreeMap<DpHandle,Slot>>=const{RefCell::new(BTreeMap::new())};
}
fn input(bytes: &[u8]) -> DpBytes {
    DpBytes {
        data: bytes.as_ptr(),
        len: bytes.len(),
    }
}
fn notify(
    handle: DpHandle,
    app: &str,
    doc: DocumentId,
    ticket: Option<&LaunchTicket>,
) -> PortResult<()> {
    let observer = HOSTS.with(|all| all.borrow().get(&handle).and_then(|s| s.observer.clone()));
    if let Some(observer) = observer
        && let Some(call) = observer.0.notify
    {
        let token = ticket.map(LaunchTicket::as_str).unwrap_or_default();
        // SAFETY: the Rc retains the context, and slices live through this call.
        let status = unsafe {
            call(
                observer.0.context,
                doc.surface,
                doc.generation,
                input(app.as_bytes()),
                input(token.as_bytes()),
            )
        };
        if status != DP_OK as DpStatus {
            return Err(PortError::Io);
        }
    }
    Ok(())
}

/// Called only by the native registration hook while holding the surface.
pub fn attach(handle: DpHandle, app: &str, gate: Rc<Recovery>) -> PortResult<()> {
    if handle == 0 || gate.app() != app {
        return Err(PortError::Denied);
    }
    HOSTS.with(|all| {
        let mut hosts = all.try_borrow_mut().map_err(|_| PortError::Busy)?;
        let slot = hosts.entry(handle).or_default();
        if slot.apps.contains_key(app) {
            return Err(PortError::Busy);
        }
        let name = app.to_string();
        gate.observe(move |doc, ticket| notify(handle, &name, doc, ticket))?;
        slot.apps.insert(app.to_string(), gate);
        Ok(())
    })
}
pub(crate) fn detach(handle: DpHandle) {
    let gates = HOSTS.with(|all| {
        all.borrow_mut()
            .get_mut(&handle)
            .map(|s| std::mem::take(&mut s.apps))
    });
    if let Some(gates) = gates {
        for gate in gates.values() {
            gate.close_all();
        }
    }
    let old = HOSTS.with(|all| all.borrow_mut().remove(&handle));
    drop(old);
}
fn lookup(handle: DpHandle, app: &[u8]) -> PortResult<Rc<Recovery>> {
    let app = std::str::from_utf8(app).map_err(|_| PortError::Invalid)?;
    HOSTS.with(|all| {
        all.borrow()
            .get(&handle)
            .and_then(|s| s.apps.get(app))
            .cloned()
            .ok_or(PortError::NotFound)
    })
}

/// # Safety
/// On success the observer's context and callbacks must stay valid until release.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_recovery_observe(
    handle: DpHandle,
    observer: DpRecoveryObserver,
) -> DpStatus {
    guard(|| {
        with_surface(handle, |_| {
            if observer.notify.is_none()
                && (!observer.context.is_null() || observer.release.is_some())
            {
                return Err(PortError::Invalid);
            }
            let callback = observer.notify.map(|_| Rc::new(Observer(observer)));
            let previous = HOSTS.with(|all| {
                std::mem::replace(
                    &mut all.borrow_mut().entry(handle).or_default().observer,
                    callback,
                )
            });
            drop(previous);
            Ok(())
        })
    })
}

/// # Safety
/// app is borrowed from the caller. out is exclusive writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_recovery_ticket(
    handle: DpHandle,
    app: DpBytes,
    generation: u64,
    out: *mut DpLaunchTicket,
) -> DpStatus {
    guarded_status(|| {
        with_surface(handle, |surface| {
            surface::check_out(out)?;
            let gate = lookup(handle, unsafe { surface::bytes(app)? })?;
            let Some(ticket) = gate.ticket(DocumentId {
                surface: surface.id(),
                generation,
            }) else {
                return Ok(DP_EMPTY as DpStatus);
            };
            let bytes = ticket
                .as_str()
                .as_bytes()
                .try_into()
                .map_err(|_| PortError::Invalid)?;
            unsafe { surface::write_out(out, DpLaunchTicket { bytes })? };
            Ok(DP_OK as DpStatus)
        })
    })
}

/// # Safety
/// app and ticket are borrowed immutable inputs for this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_recovery_crash(
    handle: DpHandle,
    app: DpBytes,
    ticket: DpBytes,
) -> DpStatus {
    guard(|| {
        with_surface(handle, |_| {
            let gate = lookup(handle, unsafe { surface::bytes(app)? })?;
            let token = std::str::from_utf8(unsafe { surface::bytes(ticket)? })
                .map_err(|_| PortError::Invalid)?;
            gate.confirm_crash(&LaunchTicket::parse(token)?)
        })
    })
}

/// # Safety
/// app is borrowed immutable input and out is exclusive writable storage.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_recovery_history(
    handle: DpHandle,
    app: DpBytes,
    out: *mut DpBuffer,
) -> DpStatus {
    guard(|| {
        with_surface(handle, |_| {
            surface::check_out(out)?;
            let gate = lookup(handle, unsafe { surface::bytes(app)? })?;
            let result = buffers::retain(gate.history_json()?)?;
            unsafe { surface::write_out(out, result) }
        })
    })
}

fn signal(handle: DpHandle, generation: u64, event: LaunchSignal) -> DpStatus {
    guarded_status(|| {
        with_surface(handle, |surface| {
            let gates = HOSTS
                .with(|all| all.borrow().get(&handle).map(|s| s.apps.clone()))
                .unwrap_or_default();
            let doc = DocumentId {
                surface: surface.id(),
                generation,
            };
            for gate in gates.values() {
                match gate.lifecycle(doc, event.clone()) {
                    Err(PortError::Stale) => continue,
                    Err(err) => return Err(err),
                    Ok(()) => return Ok(DP_OK as DpStatus),
                }
            }
            Ok(DP_EMPTY as DpStatus)
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_recovery_background(handle: DpHandle, generation: u64) -> DpStatus {
    signal(handle, generation, LaunchSignal::Background)
}
#[unsafe(no_mangle)]
pub extern "C" fn dp_recovery_closed(handle: DpHandle, generation: u64) -> DpStatus {
    signal(handle, generation, LaunchSignal::Closed)
}
