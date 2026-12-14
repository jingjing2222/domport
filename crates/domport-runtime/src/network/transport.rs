//! A single hop never follows redirects, executes script or sees a policy,
//! cookie store, JS value or callback. Dropping the receiver cancels the hop.
use crate::{
    contract::{Headers, PortError, PortResult},
    policy::{Budget, Reservation, Resource},
};
use reqwest::{
    Client, Method,
    header::{HeaderName, HeaderValue},
};
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::{
    runtime::{Builder, Runtime},
    sync::mpsc,
    task::JoinHandle,
};
use url::Url;

pub(super) enum Event {
    Head(u16, Headers),
    Bytes(Vec<u8>),
    End,
    Failure(&'static str),
}
// Stamp the I/O event before waiting for capacity. The document thread
// can be busy evaluating script while multiple requests finish.
type Arrival = (Instant, Event);
struct Sender(mpsc::Sender<Arrival>);
impl Sender {
    async fn send(&self, event: Event) -> Result<(), mpsc::error::SendError<Arrival>> {
        self.0.send((Instant::now(), event)).await
    }
}
pub(super) struct Connection {
    receiver: mpsc::Receiver<Arrival>,
    task: Option<JoinHandle<()>>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort()
        }
    }
}
impl Connection {
    #[cfg(test)]
    pub(super) fn finished(&self) -> bool {
        self.receiver.is_closed()
    }
    // sendBeacon has no observable response and may outlive a navigation.
    // Detaching the join handle keeps only the original one-hop HTTP send.
    pub fn detach(mut self) {
        self.task.take();
    }
    pub fn take(&mut self) -> Option<Arrival> {
        match self.receiver.try_recv() {
            Ok(e) => Some(e),
            Err(mpsc::error::TryRecvError::Empty) => None,
            Err(mpsc::error::TryRecvError::Disconnected) => {
                Some((Instant::now(), Event::Failure("connection lost")))
            }
        }
    }
}
fn runtime() -> PortResult<&'static Runtime> {
    static EXECUTOR: OnceLock<std::io::Result<Runtime>> = OnceLock::new();
    EXECUTOR
        .get_or_init(|| {
            Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("domport-http")
                .enable_all()
                .build()
        })
        .as_ref()
        .map_err(|_| PortError::Io)
}
pub(super) fn client(certificate: Option<&[u8]>) -> PortResult<Client> {
    let mut builder = Client::builder()
        .no_proxy()
        .referer(false)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(45))
        .pool_idle_timeout(Duration::from_secs(30))
        .user_agent("Domport/1.0");
    if let Some(pem) = certificate {
        let cert = reqwest::Certificate::from_pem(pem).map_err(|_| PortError::Invalid)?;
        builder = builder.add_root_certificate(cert);
    }
    builder.build().map_err(|_| PortError::Io)
}
// Drop the buffer before returning its charge. A cancelled async task can
// leave an already running blocking read behind, so the worker must own the
// reservation and return it with the bytes, not leave it on Connection.
struct VerifiedAsset {
    bytes: Vec<u8>,
    _charge: Reservation,
}

/// Verify bytes on an I/O worker before exposing a single response byte.
/// Use the same bounded channel, cancellation path, MIME checks and stream
/// representation as a network response. Never reopen a verified path.
pub(super) fn local(
    lease: crate::versions::Lease,
    file: crate::versions::Asset,
    budget: &Budget,
) -> PortResult<Connection> {
    verified_stream(budget, file.size, move || {
        let bytes = lease.read(&file.path)?;
        let mut headers = file.headers;
        headers.push(("content-type".into(), file.mime));
        headers.push(("content-length".into(), bytes.len().to_string()));
        Ok((headers, bytes))
    })
}

fn verified_stream(
    budget: &Budget,
    size: u64,
    read: impl FnOnce() -> crate::versions::Result<(Headers, Vec<u8>)> + Send + 'static,
) -> PortResult<Connection> {
    let charge = budget.reserve(Resource::ResponseBytes, size)?;
    let (sender, receiver) = mpsc::channel(3);
    let sender = Sender(sender);
    let task = runtime()?.spawn(async move {
        let read = tokio::task::spawn_blocking(move || {
            read().map(|(headers, bytes)| {
                (
                    headers,
                    VerifiedAsset {
                        bytes,
                        _charge: charge,
                    },
                )
            })
        })
        .await;
        let Ok(Ok((headers, asset))) = read else {
            let _ = sender.send(Event::Failure("local integrity")).await;
            return;
        };
        if sender.send(Event::Head(200, headers)).await.is_err() {
            return;
        }
        for slice in asset.bytes.chunks(16384) {
            if sender.send(Event::Bytes(slice.to_vec())).await.is_err() {
                return;
            }
        }
        drop(asset);
        let _ = sender.send(Event::End).await;
    });
    Ok(Connection {
        receiver,
        task: Some(task),
    })
}
#[cfg(test)]
#[path = "../../../../tests/ota/source/stream.rs"]
mod local_tests;

pub(super) fn start(
    client: &Client,
    method: &str,
    url: &Url,
    headers: &Headers,
    body: &[u8],
) -> PortResult<Connection> {
    let method = Method::from_bytes(method.as_bytes()).map_err(|_| PortError::Invalid)?;
    let mut request = client.request(method, url.clone());
    for (name, value) in headers {
        request = request.header(
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| PortError::Invalid)?,
            HeaderValue::from_str(value).map_err(|_| PortError::Invalid)?,
        );
    }
    if !body.is_empty() {
        request = request.body(body.to_vec())
    }
    let (sender, receiver) = mpsc::channel(3);
    let sender = Sender(sender);
    let task = runtime()?.spawn(async move {
        let mut response = match request.send().await {
            Ok(v) => v,
            Err(err) => {
                let reason = if err.is_timeout() {
                    "timeout"
                } else {
                    "network or TLS failure"
                };
                let _ = sender.send(Event::Failure(reason)).await;
                return;
            }
        };
        let headers = response
            .headers()
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string(),
                    v.as_bytes().iter().copied().map(char::from).collect(),
                )
            })
            .collect();
        let head = Event::Head(response.status().as_u16(), headers);
        if sender.send(head).await.is_err() {
            return;
        }
        loop {
            match response.chunk().await {
                Err(_) => {
                    let _ = sender
                        .send(Event::Failure("truncated or undecodable body"))
                        .await;
                    break;
                }
                Ok(None) => {
                    let _ = sender.send(Event::End).await;
                    break;
                }
                Ok(Some(bytes)) => {
                    for piece in bytes.chunks(32768) {
                        if sender.send(Event::Bytes(piece.to_vec())).await.is_err() {
                            return;
                        }
                    }
                }
            }
        }
    });
    Ok(Connection {
        task: Some(task),
        receiver,
    })
}
