//! Feature-gated, private TLS origin for a single physical trial. The caller
//! installs only anonymous fixture responses, a private per-run leaf key and
//! the matching CA. No upstream, proxy, runtime extension or URL override.
use base64::{Engine, engine::general_purpose::STANDARD};
use rustls::{
    ServerConfig, ServerConnection, StreamOwned,
    pki_types::{CertificateDer, PrivatePkcs8KeyDer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::{CStr, c_char},
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    path::Path,
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
const MAX_REQUESTS: usize = 256;
const MAX_CONNECTIONS: usize = 32;
const GATE: Duration = Duration::from_secs(20);

fn string<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value[field].as_str().ok_or("string field")
}
fn uint(value: &Value, field: &str) -> Result<usize> {
    value[field]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or("integer field")
}
fn array<'a>(value: &'a Value, field: &str) -> Result<&'a [Value]> {
    value[field]
        .as_array()
        .map(Vec::as_slice)
        .ok_or("array field")
}
fn read(file: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    let source = fs::File::open(file).map_err(|_| "asset open")?;
    source
        .take((limit + 1) as u64)
        .read_to_end(&mut output)
        .map_err(|_| "asset read")?;
    if output.is_empty() || output.len() > limit {
        return Err("asset length");
    }
    Ok(output)
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn canonical(mut value: Value) -> String {
    value.sort_all_objects();
    digest(value.to_string().as_bytes())
}
fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

struct Part {
    from: usize,
    to: usize,
    at: Duration,
    gated: bool,
}
struct Response {
    header: Vec<u8>,
    parts: Vec<Part>,
    body: Vec<u8>,
    receipt: Value,
}
impl Response {
    fn load(root: &Path, record: &Value, held: bool) -> Result<Self> {
        let method = string(record, "method")?;
        let path = string(record, "route")?;
        let sha = string(record, "sha256")?;
        let named = digest(format!("{method} {path}").as_bytes());
        if !valid_digest(sha)
            || uint(record, "status")? != 200
            || record["routeSHA256"] != named
            || record["headersSHA256"] != canonical(record["headers"].clone())
            || record["scheduleSHA256"] != canonical(record["schedule"].clone())
        {
            return Err("response metadata");
        }
        let body = read(&root.join("blobs").join(sha), 16 * 1024 * 1024)?;
        if body.len() != uint(record, "bytes")? || digest(&body) != sha {
            return Err("payload bytes");
        }
        if method == "POST" && (record["post"] != "1" || body != b"1") {
            return Err("action payload");
        }
        let mut header = String::from("HTTP/1.1 200 OK\r\n");
        let fields = record["headers"].as_object().ok_or("header map")?;
        if !fields.contains_key("content-type") {
            return Err("content type");
        }
        for (name, value) in fields {
            let value = value.as_str().ok_or("header value")?;
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                || matches!(
                    name.as_str(),
                    "set-cookie"
                        | "connection"
                        | "content-length"
                        | "transfer-encoding"
                        | "www-authenticate"
                        | "upgrade"
                        | "proxy-authenticate"
                )
                || value.bytes().any(|b| b.is_ascii_control())
            {
                return Err("unsafe fixture header");
            }
            header.push_str(&format!("{name}: {value}\r\n"));
        }
        if header.len() > 32768 {
            return Err("response header limit");
        }
        header.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        ));
        let mut parts = Vec::new();
        let mut offset = 0usize;
        let mut last = Duration::ZERO;
        for (index, item) in array(record, "schedule")?.iter().enumerate() {
            let end = offset
                .checked_add(uint(item, "size")?)
                .ok_or("schedule length")?;
            let at = Duration::from_millis(uint(item, "atMs")? as u64);
            let gated = item["waitForVisible"].as_bool().unwrap_or(false);
            if end <= offset
                || end > body.len()
                || uint(item, "offset")? != offset
                || index >= 1024
                || at < last
                || at > Duration::from_secs(3)
                || gated != (held && index == 1)
            {
                return Err("delivery schedule");
            }
            parts.push(Part {
                from: offset,
                to: end,
                at,
                gated,
            });
            offset = end;
            last = at;
        }
        if offset != body.len() || (held && parts.len() != 2) {
            return Err("incomplete schedule");
        }
        let receipt = json!({"method":method,"status":200,"routeSHA256":named,"bytes":body.len(),"sha256":sha,
            "headersSHA256":record["headersSHA256"],"scheduleSHA256":record["scheduleSHA256"],
            "chunks":parts.len(),"lastAtMs":last.as_millis()});
        Ok(Self {
            header: header.into_bytes(),
            parts,
            body,
            receipt,
        })
    }
}

struct Fixture {
    index: usize,
    native: bool,
    warm: bool,
    key: String,
    host: String,
    entry: String,
    action: Option<String>,
    detail: bool,
    stream: bool,
    payload: String,
    origin_digest: String,
    ca_digest: String,
    leaf_digest: String,
    tls: Arc<ServerConfig>,
    routes: BTreeMap<String, Response>,
}
impl Fixture {
    fn load(input: &Value) -> Result<(Self, Value)> {
        let root = Path::new(string(input, "assets")?);
        if !root.is_absolute() {
            return Err("assets directory");
        }
        let config: Value = serde_json::from_slice(&read(&root.join("web.json"), 4 * 1024 * 1024)?)
            .map_err(|_| "manifest")?;
        let ca = String::from_utf8(read(&root.join("ca.pem"), 16384)?).map_err(|_| "CA")?;
        if config["protocol"] != 1 || config["caSHA256"] != digest(ca.as_bytes()) {
            return Err("manifest identity");
        }
        for field in ["platform", "sha", "stage"] {
            if !input[field].is_null() && config[field] != input[field] {
                return Err("candidate mismatch");
            }
        }
        let trial = &input["trial"];
        let index = uint(trial, "index")?;
        let native = match string(trial, "host")? {
            "native" => true,
            "webview" | "domport" => false,
            _ => return Err("unknown host"),
        };
        let warm = match string(trial, "cache")? {
            "warm-primed" => true,
            "cold-reset" => false,
            _ => return Err("cache mode"),
        };
        let scene = string(trial, "scene")?;
        let key = match scene {
            "wordpress" => {
                let site = string(trial, "site")?;
                if !matches!(
                    site,
                    "classic-root"
                        | "classic-blog"
                        | "classic-split"
                        | "block-root"
                        | "block-blog"
                        | "block-split"
                ) {
                    return Err("wordpress layout");
                }
                format!("wordpress/{site}")
            }
            "plain-mpa" | "streaming" | "react-tooltip" | "vue-hydration"
                if trial["site"].is_null() =>
            {
                scene.to_owned()
            }
            _ => return Err("unknown scene"),
        };
        let data = &config["scenes"][&key];
        let stream = scene == "streaming";
        let detail = stream || scene == "plain-mpa";
        let network = if stream { "tail-held" } else { "loopback" };
        if data["scene"] != scene
            || data["key"] != key
            || trial["network"] != network
            || data["network"] != network
        {
            return Err("scene mismatch");
        }
        let port = uint(data, "port")?;
        let host = format!("127.0.0.1:{port}");
        let origin = format!("https://{host}");
        if !(1024..=65535).contains(&port) || data["origin"] != origin {
            return Err("private origin");
        }
        let entry = string(data, "entry")?.to_owned();
        let origin_digest = canonical(json!({"origin":origin,"entry":entry}));
        if data["originSHA256"] != origin_digest
            || (!trial["originSHA256"].is_null() && trial["originSHA256"] != origin_digest)
        {
            return Err("origin digest");
        }
        let action = match scene {
            "react-tooltip" | "vue-hydration" => Some(format!("{entry}action")),
            _ => None,
        };
        let mut routes = BTreeMap::new();
        let mut receipts = vec![];
        let mut size = 0;
        for route in array(data, "routes")? {
            let path = string(route, "route")?;
            let method = string(route, "method")?;
            if !path.starts_with('/')
                || path.starts_with("//")
                || path.contains(['\\', '#'])
                || !path.bytes().all(|b| b.is_ascii_graphic())
                || path.len() > 4096
                || (method != "GET" && !(method == "POST" && action.as_deref() == Some(path)))
                || routes.len() >= 128
            {
                return Err("route");
            }
            let response = Response::load(root, route, stream && path == entry)?;
            size += response.body.len();
            if size > 48 * 1024 * 1024 {
                return Err("aggregate bytes");
            }
            receipts.push(response.receipt.clone());
            if routes
                .insert(format!("{method} {path}"), response)
                .is_some()
            {
                return Err("duplicate route");
            }
        }
        let payload = canonical(Value::Array(receipts));
        if data["payloadSHA256"] != payload
            || (!trial["payloadSHA256"].is_null() && trial["payloadSHA256"] != payload)
            || !routes.contains_key(&format!("GET {entry}"))
            || (detail && !routes.contains_key("GET /paths/ridge.html"))
            || action
                .as_ref()
                .is_some_and(|a| !routes.contains_key(&format!("POST {a}")))
        {
            return Err("resource graph");
        }
        let cert = CertificateDer::from(
            STANDARD
                .decode(string(&config, "certificate")?)
                .map_err(|_| "certificate")?,
        );
        let leaf_digest = digest(cert.as_ref());
        let ca_digest = digest(ca.as_bytes());
        let private = PrivatePkcs8KeyDer::from(
            STANDARD
                .decode(string(&config, "key")?)
                .map_err(|_| "private key")?,
        );
        #[expect(
            deprecated,
            reason = "use the same pinned TLS provider as the mobile runtime"
        )]
        let provider = rustls::crypto::ring::default_provider();
        let tls = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|_| "TLS versions")?
            .with_no_client_auth()
            .with_single_cert(vec![cert], private.into())
            .map_err(|_| "TLS identity")?;
        let result = json!({"url":format!("{origin}{entry}"),"ca":ca,"origin":origin,"index":index,"key":key,
            "originSHA256":origin_digest,"leafSHA256":leaf_digest,"caSHA256":ca_digest,
            "scene":scene,"payloadSHA256":payload,"network":network,"apiDelayMs":0,"waitsForAPI":false,
            "actionURL":action.as_ref().map(|a| format!("{origin}{a}")) });
        Ok((
            Self {
                index,
                native,
                warm,
                key,
                host,
                entry,
                action,
                detail,
                stream,
                payload,
                origin_digest,
                ca_digest,
                leaf_digest,
                tls: Arc::new(tls),
                routes,
            },
            result,
        ))
    }
}

#[derive(Default)]
struct Phase {
    begun: Option<u128>,
    visible: Option<u128>,
    prefix: Option<u128>,
    released: Option<u128>,
    complete: Option<u128>,
    served: BTreeSet<String>,
    posts: usize,
}
impl Phase {
    fn receipt(&self) -> Value {
        let ns = |n: Option<u128>| n.map(|time| time.to_string());
        json!({"beginNs":ns(self.begun),"firstChunkNs":ns(self.prefix),"bodyVisibleNs":ns(self.visible),
            "tailReleaseNs":ns(self.released),"entryFlushedNs":ns(self.complete),"postCount":self.posts})
    }
}
struct Progress {
    priming: bool,
    phase: Phase,
    prime: Option<Value>,
    traces: Vec<Value>,
    pending: usize,
    error: Option<&'static str>,
}
struct Hub {
    fixture: Fixture,
    start: Instant,
    progress: Mutex<Progress>,
    gate: Condvar,
    stopped: AtomicBool,
}
impl Hub {
    fn lock(&self) -> Result<MutexGuard<'_, Progress>> {
        self.progress.lock().map_err(|_| "trace mutex")
    }
    fn ns(&self) -> u128 {
        self.start.elapsed().as_nanos()
    }
    fn error(&self, reason: &'static str) {
        if let Ok(mut progress) = self.lock() {
            progress.error.get_or_insert(reason);
        }
    }
    fn visible(&self) -> Result<Value> {
        let mut state = self.lock()?;
        if state.phase.visible.is_some() {
            return Err("duplicate body");
        }
        if !self.fixture.native && self.fixture.stream && state.phase.prefix.is_none() {
            return Err("body before first chunk");
        }
        let ns = self.ns();
        state.phase.visible = Some(ns);
        self.gate.notify_all();
        Ok(json!({"index":self.fixture.index,"bodyVisibleNs":ns.to_string(),"prime":state.priming}))
    }
    fn validate(&self, state: &Progress) -> Result<()> {
        let phase = &state.phase;
        let fixture = &self.fixture;
        if let Some(error) = state.error {
            return Err(error);
        }
        if state.pending != 0 {
            return Err("unfinished request");
        }
        if phase.visible.is_none() {
            return Err("body missing");
        }
        if !fixture.native {
            if phase.complete.is_none() {
                return Err("entry missing");
            }
            if fixture.stream
                && !(phase.prefix < phase.visible
                    && phase.visible < phase.released
                    && phase.released < phase.complete)
            {
                return Err("stream order");
            }
            if fixture.detail && !state.priming && !phase.served.contains("GET /paths/ridge.html") {
                return Err("missing detail");
            }
        }
        if phase.posts != usize::from(!state.priming && fixture.action.is_some()) {
            return Err("incorrect API count");
        }
        Ok(())
    }
    fn prime_complete(&self) -> Result<Value> {
        let mut state = self.lock()?;
        if !state.priming {
            return Err("not priming");
        }
        self.validate(&state)?;
        let ns = self.ns();
        state.priming = false;
        state.prime = Some(state.phase.receipt());
        state.phase = Phase {
            begun: Some(ns),
            ..Default::default()
        };
        Ok(json!({"index":self.fixture.index,"primeCompleteNs":ns.to_string()}))
    }
    fn finish(&self) -> Result<Value> {
        let state = self.lock()?;
        let error = if state.priming {
            Some("prime incomplete")
        } else {
            self.validate(&state).err()
        };
        Ok(
            json!({"index":self.fixture.index, "key":self.fixture.key, "payloadSHA256":self.fixture.payload,
            "originSHA256":self.fixture.origin_digest,"leafSHA256":self.fixture.leaf_digest,"caSHA256":self.fixture.ca_digest,
            "complete":error.is_none(),"error":error,"prime":state.prime,"measured":state.phase.receipt(),
            "requests":state.traces,"apiDelayMs":0,"waitsForAPI":false,"finishNs":self.ns().to_string()}),
        )
    }
    fn transmit(
        &self,
        key: &str,
        close: &mut StreamOwned<ServerConnection, TcpStream>,
    ) -> Result<()> {
        let response = self.fixture.routes.get(key).ok_or("unrecorded request")?;
        let post = key.starts_with("POST ");
        let entry = key.strip_prefix("GET ") == Some(&self.fixture.entry);
        let order;
        {
            let mut state = self.lock()?;
            if self.fixture.native && !post {
                return Err("native document fetch");
            }
            if post && (state.priming || state.phase.visible.is_none()) {
                return Err("early API request");
            }
            if entry && !state.phase.served.insert(key.to_owned()) {
                return Err("duplicate entry");
            }
            if key == "GET /paths/ridge.html" && (state.priming || state.phase.visible.is_none()) {
                return Err("early detail");
            }
            order = state.traces.len();
            if order >= MAX_REQUESTS {
                return Err("request count");
            }
            let mut row = response.receipt.clone();
            row["order"] = json!(order);
            row["prime"] = json!(state.priming);
            row["requestNs"] = json!(self.ns().to_string());
            state.traces.push(row);
            state.pending += 1;
        }
        let sent = (|| {
            close
                .write_all(&response.header)
                .map_err(|_| "header write")?;
            let start = Instant::now();
            for (i, part) in response.parts.iter().enumerate() {
                if part.gated {
                    let (mut state, timeout) = self
                        .gate
                        .wait_timeout_while(self.lock()?, GATE, |p| {
                            p.phase.visible.is_none() && !self.stopped.load(Ordering::Acquire)
                        })
                        .map_err(|_| "stream gate")?;
                    if timeout.timed_out() || state.phase.visible.is_none() {
                        return Err("body gate timed out");
                    }
                    state.phase.released = Some(self.ns());
                }
                if let Some(delay) = part.at.checked_sub(start.elapsed()) {
                    thread::sleep(delay);
                }
                close
                    .write_all(&response.body[part.from..part.to])
                    .map_err(|_| "body write")?;
                close.flush().map_err(|_| "chunk flush")?;
                let ns = self.ns();
                if i == 0 {
                    let mut state = self.lock()?;
                    state.traces[order]["firstFlushNs"] = json!(ns.to_string());
                    if entry {
                        state.phase.prefix = Some(ns);
                    }
                }
            }
            let ns = self.ns();
            let mut state = self.lock()?;
            state.traces[order]["flushNs"] = json!(ns.to_string());
            if entry {
                state.phase.complete = Some(ns);
            }
            if post {
                state.phase.posts += 1;
            }
            state.phase.served.insert(key.to_owned());
            Ok(())
        })();
        self.lock()?.pending -= 1;
        sent
    }
}

// Read only one bounded HTTP/1.x request from each authenticated connection.
// No cookie, query value, Authorization header or raw POST is logged.
fn request(
    io: &mut StreamOwned<ServerConnection, TcpStream>,
    host: &str,
) -> Result<Option<String>> {
    let mut reader = BufReader::new(io.take(32768));
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => return Ok(None),
        Err(e)
            if line.is_empty()
                && matches!(
                    e.kind(),
                    std::io::ErrorKind::UnexpectedEof
                        | std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::WouldBlock
                ) =>
        {
            return Ok(None);
        }
        Err(_) => return Err("request line"),
        Ok(_) => {}
    }
    let mut pieces = line.split_ascii_whitespace();
    let method = pieces.next().ok_or("method")?.to_owned();
    let target = pieces.next().ok_or("path")?.to_owned();
    if !matches!(method.as_str(), "GET" | "POST")
        || !target.starts_with('/')
        || !matches!(pieces.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        || pieces.next().is_some()
    {
        return Err("request syntax");
    }
    let mut valid_host = false;
    let mut length = None;
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|_| "headers")? == 0 {
            return Err("short headers");
        }
        if line == "\r\n" {
            break;
        }
        let (field, value) = line.split_once(':').ok_or("header")?;
        match field.to_ascii_lowercase().as_str() {
            "host" => {
                if valid_host || value.trim() != host {
                    return Err("origin mismatch");
                }
                valid_host = true;
            }
            "content-length" => {
                if length.is_some() {
                    return Err("duplicate length");
                }
                length = Some(value.trim().parse::<usize>().map_err(|_| "length")?);
            }
            "transfer-encoding" | "authorization" | "proxy-authorization" | "cookie" => {
                return Err("unsupported request");
            }
            _ => {}
        }
    }
    if !valid_host || length.unwrap_or(0) != usize::from(method == "POST") {
        return Err("request shape");
    }
    if method == "POST" {
        let mut byte = [0];
        reader.read_exact(&mut byte).map_err(|_| "action body")?;
        if byte != [b'1'] {
            return Err("action count");
        }
    }
    Ok(Some(format!("{method} {target}")))
}

fn serve(socket: TcpStream, hub: &Hub) -> Result<()> {
    socket
        .set_read_timeout(Some(Duration::from_secs(8)))
        .map_err(|_| "read timeout")?;
    socket
        .set_write_timeout(Some(Duration::from_secs(8)))
        .map_err(|_| "write timeout")?;
    let tls = ServerConnection::new(hub.fixture.tls.clone()).map_err(|_| "server TLS")?;
    let mut io = StreamOwned::new(tls, socket);
    // Browsers may speculatively open connections without issuing a request.
    // An unread preconnect carries no observation. Any HTTP refusal is fatal.
    let mut probe = [0];
    match io.sock.peek(&mut probe) {
        Ok(0) | Err(_) => return Ok(()),
        Ok(_) => {}
    }
    while io.conn.is_handshaking() {
        if io.conn.complete_io(&mut io.sock).is_err() {
            return Ok(());
        }
    }
    let Some(key) = request(&mut io, &hub.fixture.host)? else {
        return Ok(());
    };
    hub.transmit(&key, &mut io)?;
    io.conn.send_close_notify();
    let _ = io.flush();
    Ok(())
}

struct Worker {
    socket: Arc<TcpStream>,
    join: JoinHandle<()>,
}

fn dispatch(listener: TcpListener, hub: Arc<Hub>) {
    let mut workers = Vec::<Worker>::new();
    while !hub.stopped.load(Ordering::Acquire) {
        let Ok((socket, _)) = listener.accept() else {
            hub.error("accept");
            break;
        };
        if hub.stopped.load(Ordering::Acquire) {
            break;
        }
        for index in (0..workers.len()).rev() {
            if workers[index].join.is_finished() && workers.swap_remove(index).join.join().is_err()
            {
                hub.error("worker stopped");
            }
        }
        if workers.len() >= MAX_CONNECTIONS {
            hub.error("connection limit");
            continue;
        }
        let Ok(control) = socket.try_clone() else {
            hub.error("connection clone");
            continue;
        };
        let control = Arc::new(control);
        let closed = control.clone();
        let session = hub.clone();
        let worker = thread::Builder::new()
            .name("private TLS response".to_string())
            .stack_size(1024 * 1024)
            .spawn(move || {
                let outcome = serve(socket, &session);
                // The dispatcher retains a cancellation descriptor until
                // another accept. A refused request must close immediately.
                let _ = closed.shutdown(Shutdown::Both);
                if let Err(reason) = outcome {
                    session.error(reason);
                }
            });
        match worker {
            Ok(join) => workers.push(Worker {
                socket: control,
                join,
            }),
            Err(_) => hub.error("worker spawn"),
        }
    }
    for worker in &workers {
        let _ = worker.socket.shutdown(Shutdown::Both);
    }
    for worker in workers {
        if worker.join.join().is_err() {
            hub.error("worker stopped");
        }
    }
}

struct Session {
    hub: Arc<Hub>,
    listener: Option<JoinHandle<()>>,
}
impl Session {
    fn start(input: &Value) -> Result<(Self, Value)> {
        let (fixture, result) = Fixture::load(input)?;
        let listener = TcpListener::bind(&fixture.host).map_err(|_| "captured port unavailable")?;
        let progress = Progress {
            priming: fixture.warm,
            phase: Phase {
                begun: Some(0),
                ..Default::default()
            },
            prime: None,
            traces: vec![],
            pending: 0,
            error: None,
        };
        let hub = Arc::new(Hub {
            fixture,
            start: Instant::now(),
            progress: Mutex::new(progress),
            gate: Condvar::new(),
            stopped: AtomicBool::new(false),
        });
        let peer = hub.clone();
        let listener = thread::Builder::new()
            .name("web scene origin".to_string())
            .spawn(move || dispatch(listener, peer))
            .map_err(|_| "listener spawn")?;
        Ok((
            Self {
                hub,
                listener: Some(listener),
            },
            result,
        ))
    }
    fn stop(&mut self) {
        if let Some(join) = self.listener.take() {
            self.hub.stopped.store(true, Ordering::Release);
            self.hub.gate.notify_all();
            let _ = TcpStream::connect(&self.hub.fixture.host);
            if join.join().is_err() {
                self.hub.error("listener stopped");
            }
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.stop();
    }
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
fn invoke(input: &Value) -> Result<Value> {
    let mut guard = SESSION.lock().map_err(|_| "session mutex")?;
    let op = string(input, "op")?;
    if op == "init" {
        if guard.is_some() {
            return Err("active trial");
        }
        let (session, result) = Session::start(input)?;
        *guard = Some(session);
        return Ok(result);
    }
    let session = guard.as_ref().ok_or("no trial")?;
    if input.get("index").is_some() && uint(input, "index")? != session.hub.fixture.index {
        return Err("stale trial");
    }
    match op {
        "bodyVisible" => session.hub.visible(),
        "primeComplete" => session.hub.prime_complete(),
        "finish" => {
            let mut session = guard.take().ok_or("no trial")?;
            session.stop();
            session.hub.finish()
        }
        _ => Err("operation"),
    }
}

/// # Safety
/// The test driver owns a NUL-terminated JSON input and a separate writable
/// destination of exactly capacity bytes for this call. Use a 256 KiB buffer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_web_scene(
    request: *const c_char,
    dest: *mut c_char,
    capacity: usize,
) -> i32 {
    if request.is_null() || dest.is_null() || !(2..=262144).contains(&capacity) {
        return -1;
    }
    // SAFETY: the driver guarantees a readable NUL-terminated input.
    let bytes = unsafe { CStr::from_ptr(request) }.to_bytes();
    if bytes.len() > 65536 {
        return -1;
    }
    let result = std::panic::catch_unwind(|| {
        let input = serde_json::from_slice(bytes).map_err(|_| "request JSON")?;
        invoke(&input)
    });
    let (code, output) = match result {
        Ok(Ok(v)) => (0, v),
        Ok(Err(reason)) => (-2, json!({"error":reason})),
        Err(_) => (-3, json!({"error":"web trial failure"})),
    };
    let Ok(body) = serde_json::to_vec(&output) else {
        return -3;
    };
    if body.len() >= capacity {
        return -4;
    }
    // SAFETY: size checked above and the driver owns the destination.
    unsafe {
        std::ptr::copy_nonoverlapping(body.as_ptr(), dest.cast::<u8>(), body.len());
        *dest.add(body.len()) = 0;
    }
    code
}

#[cfg(test)]
#[path = "host.rs"]
mod host;
