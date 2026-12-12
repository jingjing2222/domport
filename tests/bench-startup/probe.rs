//! Test-only preparation and loopback TLS peer for the physical startup suite.
//! The shipping libraries never compile this module.
use base64::{Engine, engine::general_purpose::STANDARD};
use domport_runtime::{
    sources::Application,
    versions::{Expected, InstallMode, Store},
};
use rustls::{
    ServerConfig, ServerConnection, StreamOwned,
    pki_types::{CertificateDer, PrivatePkcs8KeyDer},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, c_char},
    fs,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
fn read(path: &Path) -> Result<Vec<u8>> {
    fs::read(path).map_err(|_| "fixture read")
}
fn json_file(root: &Path, name: &str) -> Result<Value> {
    serde_json::from_slice(&read(&root.join(name))?).map_err(|_| "fixture schema")
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().ok_or("missing field")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

struct Assets {
    random: &'static dyn rustls::crypto::SecureRandom,
    path: PathBuf,
    origin: String,
    manifest: Value,
    plan: Value,
    registration: Value,
}
struct Trial {
    index: u64,
    trial: Value,
    start: Instant,
    requests: Vec<Value>,
    connections: u32,
    registration: Option<Value>,
    before: Value,
    endpoint: Option<std::net::SocketAddr>,
}
type Active = Arc<Mutex<Option<Trial>>>;
struct Session {
    assets: Arc<Assets>,
    tls: Arc<ServerConfig>,
    active: Active,
}
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn snapshot(store: &Store) -> Result<Value> {
    let state = store.state().map_err(|_| "read state")?;
    let version = |r: &Option<domport_runtime::versions::Release>| {
        r.as_ref()
            .map(|r| json!({"version":r.version,"digest":r.digest}))
    };
    Ok(
        json!({"bundled":version(&state.bundled),"stable":version(&state.stable),"staged":version(&state.staged),
        "previous":version(&state.previous),"quarantine":state.quarantine,"highest":state.highest}),
    )
}
fn open(config: &Value) -> Result<Application> {
    Application::from_json(
        &serde_json::to_vec(config).map_err(|_| "config encoding")?,
        true,
    )
    .map_err(|_| "registration")
}
fn stage(store: &Store, assets: &Assets, version: u32) -> Result<()> {
    let bytes = read(&assets.path.join(format!("v{version}.dpk")))?;
    let expected = Expected {
        digest: digest(&bytes),
        size: bytes.len() as u64,
        version,
    };
    if assets.manifest["payloads"][version as usize - 1]["package"] != expected.digest {
        return Err("fixture integrity");
    }
    store
        .install(
            bytes.as_slice(),
            InstallMode::Staged {
                expected,
                approval: None,
            },
        )
        .map_err(|_| "stage")?;
    Ok(())
}
impl Session {
    fn new(path: PathBuf) -> Result<Self> {
        if !path.is_absolute() {
            return Err("assets path");
        }
        let plan = json_file(&path, "plan.json")?;
        let mut manifest = json_file(&path, "server.json")?;
        let registration = json_file(&path, "config.json")?;
        for version in 1..=4 {
            let card = read(&path.join(format!("card{version}.html")))?;
            let bundle = read(&path.join(format!("v{version}.dpk")))?;
            let proof = &manifest["payloads"][version - 1];
            if proof["html"] != digest(&card) || proof["package"] != digest(&bundle) {
                return Err("payload integrity");
            }
        }
        let cert = CertificateDer::from(
            STANDARD
                .decode(string(&manifest, "cert")?)
                .map_err(|_| "certificate")?,
        );
        let key = PrivatePkcs8KeyDer::from(
            STANDARD
                .decode(string(&manifest, "key")?)
                .map_err(|_| "key")?,
        );
        manifest["key"] = Value::Null;
        // Match the transport backend of the mobile SDK for this ephemeral
        // 127.0.0.1 peer. It uses no external identity or production secrets.
        #[expect(deprecated, reason = "the pinned SDK uses ring on both mobile targets")]
        let provider = rustls::crypto::ring::default_provider();
        let random = provider.secure_random;
        let tls = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|_| "TLS versions")?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key.into())
            .map_err(|_| "TLS config")?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "bind")?;
        let origin = format!("https://{}", listener.local_addr().map_err(|_| "address")?);
        let assets = Arc::new(Assets {
            random,
            path,
            origin,
            manifest,
            plan,
            registration,
        });
        let session = Self {
            assets,
            tls: Arc::new(tls),
            active: Arc::new(Mutex::new(None)),
        };
        session.peer(listener, None)?;
        Ok(session)
    }
    fn peer(&self, listener: TcpListener, owner: Option<u64>) -> Result<()> {
        let tls = self.tls.clone();
        let assets = self.assets.clone();
        let active = self.active.clone();
        thread::Builder::new()
            .name("startup-peer".into())
            .spawn(move || {
                for stream in listener.incoming().map_while(std::result::Result::ok) {
                    let (Ok(mut guard), Some(peer)) = (active.lock(), stream.peer_addr().ok())
                    else {
                        continue;
                    };
                    if owner.is_some() && guard.as_ref().map(|t| t.index) != owner {
                        break;
                    }
                    let Some(trial) = guard.as_mut() else {
                        continue;
                    };
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    trial.connections += 1;
                    domport_runtime::startup_probe::record(
                        "connection",
                        0,
                        trial.connections as u64,
                        None,
                    );
                    let index = trial.index;
                    // A local package must never open an update connection on this path.
                    if trial.trial["network"] == "update-unreachable" || trial.connections > 64 {
                        continue;
                    }
                    drop(guard);
                    let active = active.clone();
                    let tls = tls.clone();
                    let assets = assets.clone();
                    thread::spawn(move || {
                        let _ = serve(stream, tls, &assets, &active, index);
                    });
                }
            })
            .map_err(|_| "listener")?;
        Ok(())
    }
    fn prepare(&self, index: u64, directory: PathBuf) -> Result<Value> {
        let mut active = self.active.lock().map_err(|_| "busy")?;
        if active.is_some() {
            return Err("collect the preceding trial first");
        }
        let assets = &self.assets;
        let trial = assets.plan["trials"]
            .get(index as usize)
            .filter(|t| t["index"] == index)
            .ok_or("trial")?
            .clone();
        if !directory.is_absolute() {
            return Err("absolute directory");
        }
        fs::create_dir_all(&directory).map_err(|_| "private directory")?;
        if directory
            .read_dir()
            .map_err(|_| "directory")?
            .next()
            .is_some()
        {
            return Err("trial directory must be empty");
        }
        let version = trial["version"]
            .as_u64()
            .filter(|v| (1..=3).contains(v))
            .ok_or("version")?;
        let scenario = string(&trial, "scenario")?;
        let mut registration = None;
        let mut endpoint = None;
        let mut before = Value::Null;
        if trial["host"] == "domport" && !scenario.starts_with("url-") {
            let mut config = assets.registration.clone();
            let mut secret = [0; 32];
            assets.random.fill(&mut secret).map_err(|_| "randomness")?;
            config["localKey"] = json!(digest(&secret));
            secret.fill(0);
            config["directory"] = json!(directory.join("catalog"));
            // Each update worker owns a distinct port. A late check from the
            // preceding application must not be charged to a new entry.
            let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "update bind")?;
            let addr = listener.local_addr().map_err(|_| "update address")?;
            config["endpoint"] = json!(format!("https://{addr}"));
            endpoint = Some(addr);
            self.peer(listener, Some(index))?;
            config["loopbackCa"] = assets.manifest["ca"].clone();
            if scenario == "first-acquisition" {
                config["bundle"] = Value::Null
            } else {
                config["bundledPath"] = json!(assets.path.join("v1.dpk"))
            }
            // Leave first install and first acquisition completely untouched. Only
            // reentries have an existing store before the timed host entry call.
            if matches!(scenario, "stable-reentry" | "new-candidate" | "recovery") {
                let app = open(&config)?;
                let store = app.store();
                stage(store, assets, 2)?;
                store
                    .promote(&store.pin().map_err(|_| "pin")?)
                    .map_err(|_| "promote")?;
                if scenario != "stable-reentry" {
                    stage(store, assets, if scenario == "recovery" { 4 } else { 3 })?
                }
                before = snapshot(store)?;
            }
            registration = Some(config);
        }
        let reply = json!({"registration":registration,"version":version,"ca":assets.manifest["ca"],
            "html":assets.path.join(format!("card{version}.html")),
            "url":format!("{}/app/card{version}.html",assets.origin)});
        let start = Instant::now();
        domport_runtime::startup_probe::begin(start);
        *active = Some(Trial {
            index,
            trial,
            requests: vec![],
            connections: 0,
            endpoint,
            start,
            registration,
            before,
        });
        Ok(reply)
    }
    fn trace(&self, index: u64) -> Result<Value> {
        let mut active = self.active.lock().map_err(|_| "busy")?;
        if active.as_ref().is_none_or(|t| t.index != index) {
            return Err("wrong trial");
        }
        let trial = active.take().ok_or("missing trial")?;
        let trace = domport_runtime::startup_probe::end();
        let freeze = trial.start.elapsed().as_nanos().to_string();
        drop(active);
        if let Some(addr) = trial.endpoint {
            // Wake the old listener. It observes the retired owner before
            // processing another connection and then drops its socket.
            let _ = TcpStream::connect_timeout(&addr, Duration::from_millis(200));
        }
        let after = if let Some(config) = trial.registration {
            snapshot(open(&config)?.store())?
        } else {
            Value::Null
        };
        Ok(
            json!({"index":index,"events":trace,"origin":self.assets.origin,"freezeNs":freeze,"requests":trial.requests,"connections":trial.connections,
            "before":trial.before,"after":after,"payload":self.assets.manifest["payloads"][trial.trial["version"].as_u64().ok_or("version")? as usize-1]}),
        )
    }
}
fn serve(
    stream: TcpStream,
    tls: Arc<ServerConfig>,
    assets: &Assets,
    active: &Active,
    index: u64,
) -> std::io::Result<()> {
    use std::io::{Error, Read};
    stream.set_read_timeout(Some(Duration::from_secs(8)))?;
    stream.set_write_timeout(Some(Duration::from_secs(8)))?;
    let connection = ServerConnection::new(tls).map_err(Error::other)?;
    let mut io = StreamOwned::new(connection, stream);
    let mut request = BufReader::new((&mut io).take(16384));
    let mut line = String::new();
    request.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or_else(|| Error::other("request"))?;
    let path = parts.next().ok_or_else(|| Error::other("path"))?;
    let mut validators = Vec::new();
    loop {
        let mut header = String::new();
        if request.read_line(&mut header)? == 0 {
            return Err(Error::other("partial request"));
        }
        if header == "\r\n" {
            break;
        }
        if let Some((name, value)) = header.split_once(':')
            && name.eq_ignore_ascii_case("if-none-match")
        {
            validators.push(value.trim().to_owned());
        }
    }
    let (kind, file, mime, cache) = if path == assets.manifest["channelPath"] {
        (
            "channel",
            "stable.dpc",
            "application/vnd.domport.channel",
            "no-cache, must-revalidate",
        )
    } else if path == assets.manifest["packagePath"] {
        (
            "package",
            "v2.dpk",
            "application/vnd.domport.package",
            "public, max-age=31536000, immutable",
        )
    } else if path == "/app/card2.html" || path == "/app/card3.html" {
        (
            "web",
            &path[5..],
            "text/html; charset=utf-8",
            "public, max-age=3600",
        )
    } else {
        ("unknown", "", "text/plain", "no-store")
    };
    let bytes = if file.is_empty() {
        Vec::new()
    } else {
        fs::read(assets.path.join(file))?
    };
    let hash = digest(&bytes);
    let tag = format!("\"{hash}\"");
    let conditional = validators
        .iter()
        .flat_map(|line| line.split(','))
        .map(str::trim)
        .any(|v| v == "*" || v.strip_prefix("W/").unwrap_or(v) == tag);
    let status = if method != "GET" || kind == "unknown" {
        "404 Not Found"
    } else if conditional {
        "304 Not Modified"
    } else {
        "200 OK"
    };
    let (order, delay) = {
        let mut guard = active.lock().map_err(|_| Error::other("active"))?;
        let trial = guard
            .as_mut()
            .filter(|t| t.index == index)
            .ok_or_else(|| Error::other("retired"))?;
        let order = trial.requests.len();
        let delay = if trial.trial["network"] == "update-delayed-5000ms" && kind != "web" {
            Duration::from_millis(5000)
        } else {
            Duration::ZERO
        };
        trial.requests.push(
            json!({"order":order,"elapsed":trial.start.elapsed().as_nanos().to_string(),
            "kind":kind,"path":path,"method":method,"sha256":hash,"status":status,
            "delayNs": delay.as_nanos().to_string(),"flushNs":null}),
        );
        (order, delay)
    };
    if !delay.is_zero() {
        thread::sleep(delay);
    }
    write!(
        io,
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nConnection: close\r\nCache-Control: {cache}\r\nETag: \"{hash}\"\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\n\r\n",
        bytes.len()
    )?;
    if !conditional && method == "GET" {
        io.write_all(&bytes)?
    }
    io.conn.send_close_notify();
    io.flush()?;
    // The peer can outlive the measured frame and even the trial. Stamp a
    // completed reply only while this request still belongs to the owner.
    let mut guard = active.lock().map_err(|_| Error::other("active"))?;
    if let Some(trial) = guard.as_mut().filter(|t| t.index == index) {
        trial.requests[order]["flushNs"] = json!(trial.start.elapsed().as_nanos().to_string());
    }
    Ok(())
}
fn invoke(request: &Value) -> Result<Value> {
    let mut guard = SESSION.lock().map_err(|_| "session")?;
    let op = string(request, "op")?;
    if op == "init" {
        if guard.is_some() {
            return Err("already initialized");
        }
        let session = Session::new(string(request, "assets")?.into())?;
        let result = json!({"origin":session.assets.origin,"ca":session.assets.manifest["ca"]});
        *guard = Some(session);
        return Ok(result);
    }
    let session = guard.as_ref().ok_or("not initialized")?;
    let index = request["index"].as_u64().ok_or("index")?;
    match op {
        "prepare" => session.prepare(index, string(request, "directory")?.into()),
        "trace" => session.trace(index),
        _ => Err("operation"),
    }
}

/// # Safety
/// The in-process test driver owns a readable, NUL-terminated UTF-8 request
/// and a separate writable destination of exactly 'capacity' bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dp_bench(
    request: *const c_char,
    dest: *mut c_char,
    capacity: usize,
) -> i32 {
    if request.is_null() || dest.is_null() || !(2..=262144).contains(&capacity) {
        return -1;
    }
    // SAFETY: these pointers belong to the private, synchronous test driver.
    let bytes = unsafe { CStr::from_ptr(request) }.to_bytes();
    if bytes.len() > 65536 {
        return -1;
    }
    let result = std::panic::catch_unwind(|| {
        let input = serde_json::from_slice(bytes).map_err(|_| "request")?;
        invoke(&input)
    });
    let (status, value) = match result {
        Ok(Ok(v)) => (0, v),
        Ok(Err(reason)) => (-2, json!({"error":reason})),
        Err(_) => (-3, json!({"error":"probe failure"})),
    };
    let Ok(json) = serde_json::to_vec(&value) else {
        return -3;
    };
    if json.len() >= capacity {
        return -4;
    }
    // SAFETY: capacity and non-aliasing are caller guarantees. Reserve the
    // last byte for the terminator and never return a view into Rust storage.
    unsafe {
        std::ptr::copy_nonoverlapping(json.as_ptr(), dest.cast::<u8>(), json.len());
        *dest.add(json.len()) = 0;
    }
    status
}

#[cfg(test)]
#[path = "host.rs"]
mod host;
