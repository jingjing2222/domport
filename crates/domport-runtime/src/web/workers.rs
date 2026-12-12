//! Dedicated workers. Threads exchange bounded copied data only, with no
//! document pointer, QuickJS value, host grants or asynchronous UI wait.
use super::modules::{Graph, Sources};
use crate::{
    bindings::bridge,
    contract::PortError,
    policy::{Budget, Resource},
};
use rquickjs::{
    CatchResultExt, Context, Ctx, Error, Exception, Function, Module, Object, Result as JsResult,
    Runtime, Value, context::EvalOptions, qjs,
};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread,
    time::{Duration, Instant},
};

const MAX_MESSAGE: usize = 1024 * 1024;
const CHANNEL_SIZE: usize = 32;

// The only constructor calls QuickJS's own object writer. Never deserialize
// bytes from JS, a file, a cache or the network. No SAB or bytecode flags.
pub(crate) struct Packet(Vec<u8>);
impl Packet {
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
    pub(crate) fn encode(value: Value<'_>) -> JsResult<Self> {
        let ctx = value.ctx();
        let mut len = 0;
        let raw = ctx.as_raw().as_ptr();
        // SAFETY: value belongs to this context, which is locked throughout
        // the call. The returned allocation belongs to QuickJS until js_free.
        let data = unsafe {
            qjs::JS_WriteObject(
                raw,
                &mut len,
                value.as_raw(),
                qjs::JS_WRITE_OBJ_REFERENCE as i32,
            )
        };
        if data.is_null() {
            return Err(Error::Exception);
        }
        let len = len as usize;
        // SAFETY: JS_WriteObject returned this many initialized bytes and
        // no JS call or reference to this slice survives the copy.
        let bytes =
            (len <= MAX_MESSAGE).then(|| unsafe { std::slice::from_raw_parts(data, len) }.to_vec());
        // SAFETY: free the allocation exactly once, with its originating VM.
        unsafe { qjs::js_free(raw, data.cast()) };
        bytes
            .map(Self)
            .ok_or_else(|| Exception::throw_range(ctx, "Message exceeds limit"))
    }
    pub(crate) fn decode<'js>(self, ctx: &Ctx<'js>) -> JsResult<Value<'js>> {
        // SAFETY: this private, immutable packet was written by the same
        // QuickJS build, in this process, with references only. JS_ReadObject
        // copies the bytes and transfers one owned value to the new context.
        let raw = unsafe {
            qjs::JS_ReadObject(
                ctx.as_raw().as_ptr(),
                self.0.as_ptr(),
                self.0.len() as _,
                qjs::JS_READ_OBJ_REFERENCE as i32,
            )
        };
        // SAFETY: raw just came from ctx and ownership passes to Value once.
        let value = unsafe { Value::from_raw(ctx.clone(), raw) };
        if value.is_exception() {
            Err(Error::Exception)
        } else {
            Ok(value)
        }
    }
}

enum Notice {
    Message(Packet),
    Exception(String),
    Fatal(String),
    Closed,
}
type Response = (u32, Notice);

fn is_proxy(value: Value<'_>) -> bool {
    // SAFETY: the class query only inspects this live value in its own context.
    unsafe { qjs::JS_IsProxy(value.as_raw()) }
}

fn structured_data<'js>(ctx: &Ctx<'js>) -> JsResult<Function<'js>> {
    ctx.eval(include_str!("clone.js"))
}

type Terminal = Arc<OnceLock<Result<(), String>>>;
struct Worker {
    terminal: Terminal,
    stop: Arc<AtomicBool>,
    input: SyncSender<Packet>,
}

/// A worker always has room to report completion, even if it fills the data
/// queue before the first poll. Snapshot the terminal slot *before* draining
/// to avoid overtaking a last postMessage racing with an empty receive.
fn next_notice(workers: &HashMap<u32, Worker>, replies: &Receiver<Response>) -> Option<Response> {
    let ended = workers
        .iter()
        .find_map(|(&id, w)| w.terminal.get().map(|result| (id, result)));
    while let Ok((id, notice)) = replies.try_recv() {
        if workers.contains_key(&id) {
            return Some((id, notice));
        }
    }
    ended.map(|(id, result)| {
        (
            id,
            match result {
                Ok(()) => Notice::Closed,
                Err(error) => Notice::Fatal(error.clone()),
            },
        )
    })
}

impl Drop for Worker {
    fn drop(&mut self) {
        // Closing the sender releases an idle thread. Running JavaScript is
        // interrupted, including on navigation and document destruction.
        self.stop.store(true, Ordering::Release);
    }
}

struct Job {
    id: u32,
    name: String,
    url: String,
    code: Arc<str>,
    module: bool,
    graph: Graph,
    input: Receiver<Packet>,
    output: SyncSender<Response>,
    stop: Arc<AtomicBool>,
}

impl Job {
    fn run(mut self) -> Result<(), String> {
        #[cfg(all(
            feature = "framework-fixtures",
            any(target_os = "ios", target_os = "android")
        ))]
        crate::web_integration::stack::verify("worker", 2 * 1024 * 1024)?;
        let runtime = Runtime::new().map_err(|e| e.to_string())?;
        runtime.set_memory_limit(32 * 1024 * 1024);
        runtime.set_max_stack_size(384 * 1024);
        let stop = self.stop.clone();
        let start = Rc::new(Cell::new(Instant::now()));
        let timer = start.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            stop.load(Ordering::Acquire) || timer.get().elapsed() > Duration::from_secs(5)
        })));
        if self.module {
            self.graph.code.insert(self.url.clone(), self.code.clone());
        }
        Sources(Rc::new(RefCell::new(self.graph))).install(&runtime);
        let context = Context::full(&runtime).map_err(|e| e.to_string())?;
        context.with(|ctx| {
            let result = (|| -> JsResult<()> {
                let id = self.id;
                let output = self.output;
                let reports = output.clone();
                let report = Function::new(ctx.clone(), move |message: String| {
                    // A reported event-handler exception is not a fatal entry
                    // script error. Reporting never waits for the parent thread.
                    let _ = reports.try_send((id, Notice::Exception(message)));
                })?;
                let send = Function::new(ctx.clone(), move |cx: Ctx<'_>, value: Value<'_>| {
                    let packet = Packet::encode(value)?;
                    output
                        .try_send((id, Notice::Message(packet)))
                        .map_err(|_| Exception::throw_range(&cx, "Worker queue full"))
                })?;
                let stop = self.stop.clone();
                let close =
                    Function::new(ctx.clone(), move || stop.store(true, Ordering::Release))?;
                let boot: Function = ctx.eval(include_str!("worker-global.js"))?;
                let receive: Function = boot.call((
                    send,
                    close,
                    self.name,
                    self.url.clone(),
                    report,
                    structured_data(&ctx)?,
                    Function::new(ctx.clone(), is_proxy)?,
                ))?;
                if self.module {
                    let evaluation = Module::import(&ctx, self.url)?;
                    evaluation.finish::<()>()?;
                } else {
                    let mut options = EvalOptions::default();
                    options.strict = false;
                    options.filename = Some(self.url);
                    ctx.eval_with_options::<(), _>(self.code.as_bytes(), options)?;
                }
                ctx.drain_jobs()
                    .map_err(|_| Exception::throw_message(&ctx, "Worker job failed"))?;
                while !self.stop.load(Ordering::Acquire) {
                    let Ok(input) = self.input.recv() else {
                        break;
                    };
                    if self.stop.load(Ordering::Acquire) {
                        break;
                    }
                    start.set(Instant::now());
                    receive.call::<_, ()>((input.decode(&ctx)?,))?;
                    ctx.drain_jobs()
                        .map_err(|_| Exception::throw_message(&ctx, "Worker job failed"))?;
                }
                Ok(())
            })();
            result.catch(&ctx).map_err(|e| e.to_string())
        })
    }
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    sources: Sources,
    budget: Budget,
) -> JsResult<()> {
    port.set("structuredData", structured_data(ctx)?)?;
    port.set("isProxy", Function::new(ctx.clone(), is_proxy)?)?;
    let serial = Cell::new(0u32);
    let (output, replies) = mpsc::sync_channel::<Response>(CHANNEL_SIZE);
    let workers = Rc::new(RefCell::new(HashMap::<u32, Worker>::new()));
    let spawn = workers.clone();
    port.set(
        "workerStart",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, path: String, module: bool, name: String| {
                let (url, code) = bridge(&cx, sources.0.borrow().worker(&path))?;
                let id = bridge(&cx, serial.get().checked_add(1).ok_or(PortError::Quota))?;
                if (spawn.borrow().len() as u64) >= budget.limits().workers {
                    return bridge(&cx, Err(PortError::Quota));
                }
                // Hold the reservation until the worker thread actually exits.
                // Terminate only requests cancellation and cannot recycle it early.
                let permit = bridge(&cx, budget.reserve(Resource::Workers, 1))?;
                serial.set(id);
                let (input, inbox) = mpsc::sync_channel(CHANNEL_SIZE);
                let stop = Arc::new(AtomicBool::new(false));
                let job = Job {
                    id,
                    name,
                    url,
                    code,
                    module,
                    graph: sources.0.borrow().clone(),
                    input: inbox,
                    output: output.clone(),
                    stop: stop.clone(),
                };
                let terminal = Terminal::default();
                let final_state = terminal.clone();
                let thread = thread::Builder::new()
                    .stack_size(2 * 1024 * 1024)
                    .name(format!("domport-worker-{id}"))
                    .spawn(move || {
                        let _permit = permit;
                        let result = job
                            .run()
                            .map_err(|error| error.chars().take(8192).collect());
                        let _ = final_state.set(result);
                    });
                bridge(&cx, thread.map_err(|_| PortError::Io))?;
                spawn.borrow_mut().insert(
                    id,
                    Worker {
                        input,
                        stop,
                        terminal,
                    },
                );
                Ok(id)
            },
        )?,
    )?;
    let send = workers.clone();
    port.set(
        "workerSend",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, id: u32, value: Value<'js>| {
                let packet = Packet::encode(value)?;
                let result = send.borrow().get(&id).map_or(Ok(()), |worker| {
                    match worker.input.try_send(packet) {
                        Ok(()) | Err(TrySendError::Disconnected(_)) => Ok(()),
                        Err(TrySendError::Full(_)) => Err(PortError::Quota),
                    }
                });
                bridge(&cx, result)
            },
        )?,
    )?;
    let poll = workers.clone();
    port.set(
        "workerPoll",
        Function::new(ctx.clone(), move |cx: Ctx<'js>| {
            let next = next_notice(&poll.borrow(), &replies);
            if let Some((id, outcome)) = next {
                if matches!(outcome, Notice::Fatal(_) | Notice::Closed) {
                    poll.borrow_mut().remove(&id);
                }
                let response = Object::new_proto(cx.clone(), None)?;
                response.set("id", id)?;
                match outcome {
                    Notice::Message(value) => response.set("data", value.decode(&cx)?)?,
                    Notice::Exception(error) => response.set("error", error)?,
                    Notice::Fatal(error) => {
                        response.set("error", error)?;
                        response.set("closed", true)?;
                    }
                    Notice::Closed => response.set("closed", true)?,
                }
                return Ok(Some(response));
            }
            Ok::<_, Error>(None)
        })?,
    )?;
    port.set(
        "workerStop",
        Function::new(ctx.clone(), move |id: u32| {
            workers.borrow_mut().remove(&id);
        })?,
    )?;
    port.set(
        "clone",
        Function::new(ctx.clone(), |cx: Ctx<'js>, value: Value<'js>| {
            Packet::encode(value)?.decode(&cx)
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_follows_every_packet_even_if_no_poll_occurs_until_exit() {
        for fail in [false, true] {
            let (input, inbox) = mpsc::sync_channel(1);
            let (output, replies) = mpsc::sync_channel(CHANNEL_SIZE);
            let terminal = Terminal::default();
            let stop = Arc::new(AtomicBool::new(false));
            let workers = HashMap::from([(
                1,
                Worker {
                    input,
                    stop: stop.clone(),
                    terminal: terminal.clone(),
                },
            )]);
            let finish = if fail {
                "throw Error('failed after last post')"
            } else {
                "close()"
            };
            let job = Job {
                id: 1,
                name: String::new(),
                url: "https://fixture.test/terminal.js".into(),
                code: format!("for(let i=0;i<{CHANNEL_SIZE};i++) postMessage(i); {finish}").into(),
                module: false,
                graph: Graph::default(),
                input: inbox,
                output,
                stop,
            };
            terminal.set(job.run()).unwrap();
            for _ in 0..CHANNEL_SIZE {
                assert!(matches!(
                    next_notice(&workers, &replies),
                    Some((1, Notice::Message(_)))
                ));
            }
            match next_notice(&workers, &replies) {
                Some((1, Notice::Fatal(error))) if fail => {
                    assert!(error.contains("failed after last post"))
                }
                Some((1, Notice::Closed)) if !fail => (),
                _ => panic!("lost terminal notification"),
            }
        }
    }
}
