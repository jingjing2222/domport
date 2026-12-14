//! Host-owned update checks. An entry is inert until the compositor reports
//! real body content. Explicit prefetch is the only earlier network path.
//! Workers stage versions independently of any VM, view or document.
mod channel;
mod partial;
mod transfer;

use crate::versions::{self, Release, Store};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Configuration,
    Worker,
    Network,
    Http(u16),
    Protocol,
    Cancelled,
    Store(versions::Error),
}
impl From<versions::Error> for Error {
    fn from(value: versions::Error) -> Self {
        match value {
            versions::Error::Cancelled => Self::Cancelled,
            _ => Self::Store(value),
        }
    }
}
impl From<std::io::Error> for Error {
    fn from(value: std::io::Error) -> Self {
        versions::Error::from(value).into()
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Update {self:?}")
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The server revalidated a verified channel whose package is still local.
    NotModified(u32),
    Current(u32),
    /// Installation committed. Adoption and promotion are separate operations.
    Staged(Release),
}

#[derive(Clone, Debug)]
pub struct Options {
    /// Canonical HTTPS deployment origin supplied by the host, never the page.
    pub endpoint: String,
    /// Private, app-owned cache parent. Partial files are expendable.
    pub cache: PathBuf,
    pub attempts: u8,
    pub request_timeout: Duration,
    pub retry_delay: Duration,
    /// A test CA may be added only for a literal loopback deployment.
    pub loopback_ca: Option<Vec<u8>>,
}
impl Options {
    pub fn new(endpoint: String, cache: PathBuf) -> Self {
        Self {
            endpoint,
            cache,
            attempts: 3,
            request_timeout: Duration::from_secs(90),
            retry_delay: Duration::from_millis(400),
            loopback_ca: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Checking,
    Downloading,
    Backoff,
    Installing,
    Finished,
}
#[derive(Clone, Copy, Debug, Default)]
pub struct Progress {
    pub phase: Phase,
    pub attempt: u8,
    pub received: u64,
    pub total: u64,
    pub resumed_from: u64,
}

struct Job {
    cancel: watch::Sender<bool>,
    progress: Mutex<Progress>,
    result: Mutex<Option<Result<Outcome>>>,
}

/// A coalesced job. The host can poll from its event loop without ever joining
/// the I/O worker. Cancellation applies to the transfer shared by all handles.
#[derive(Clone)]
pub struct Update(Arc<Job>);
impl Update {
    pub fn cancel(&self) {
        self.0.cancel.send_replace(true);
    }
    pub fn progress(&self) -> Progress {
        *self.0.progress.lock().unwrap()
    }
    pub fn result(&self) -> Option<Result<Outcome>> {
        self.0.result.lock().unwrap().clone()
    }
    pub fn same_transfer(&self, other: &Update) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}
struct Host {
    store: Store,
    options: Options,
    active: Mutex<Option<Update>>,
    validated: Mutex<Option<channel::Validated>>,
}

#[derive(Clone)]
pub struct Updater(Arc<Host>);
impl Updater {
    pub fn new(store: Store, options: Options) -> Result<Self> {
        let url = Url::parse(&options.endpoint).map_err(|_| Error::Configuration)?;
        if url.scheme() != "https"
            || url.origin().ascii_serialization() != options.endpoint
            || !options.cache.is_absolute()
            || !(1..=5).contains(&options.attempts)
            || options.request_timeout.is_zero()
            || options.request_timeout > Duration::from_secs(600)
            || options.retry_delay > Duration::from_secs(10)
            || (options.loopback_ca.is_some()
                && !matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
                && !matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback()))
        {
            return Err(Error::Configuration);
        }
        Ok(Self(Arc::new(Host {
            store,
            options,
            active: Mutex::new(None),
            validated: Mutex::new(None),
        })))
    }

    /// Create one guard per pinned document. This performs no filesystem,
    /// DNS, network or VM work. Retire it on navigation or disposal.
    pub fn entry(&self, generation: u64) -> Entry {
        Entry {
            updater: self.clone(),
            generation,
            started: false,
        }
    }

    pub(crate) fn registered_with(&self, store: &Store) -> bool {
        std::ptr::eq(self.0.store.registration(), store.registration())
    }

    /// Explicit native prefetch, also usable when no local release exists.
    pub fn prefetch(&self) -> Result<Update> {
        let mut slot = self.0.active.lock().unwrap();
        if let Some(job) = slot.as_ref().filter(|job| job.result().is_none()) {
            return Ok(job.clone());
        }
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record("update", 0, 0, None);
        let (cancel, receiver) = watch::channel(false);
        let job = Update(Arc::new(Job {
            cancel,
            progress: Mutex::new(Progress::default()),
            result: Mutex::new(None),
        }));
        let worker = job.clone();
        let host = self.0.clone();
        std::thread::Builder::new()
            .name("Domport update".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(|| {
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|_| Error::Worker)?;
                    runtime.block_on(transfer::run(&host, &worker.0, receiver))
                })
                .unwrap_or(Err(Error::Worker));
                worker.0.progress.lock().unwrap().phase = Phase::Finished;
                *worker.0.result.lock().unwrap() = Some(result);
            })
            .map_err(|_| Error::Worker)?;
        *slot = Some(job.clone());
        Ok(job)
    }
}

pub struct Entry {
    updater: Updater,
    generation: u64,
    started: bool,
}
impl Entry {
    /// Only a native presentation of meaningful body content qualifies.
    /// A splash, submitted batch, layout or stale generation is a no-op.
    pub fn presented(&mut self, generation: u64, meaningful_body: bool) -> Result<Option<Update>> {
        if self.started || !meaningful_body || generation != self.generation || generation == 0 {
            return Ok(None);
        }
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record("post-presentation-update", generation, 0, None);
        let update = self.updater.prefetch()?;
        self.started = true;
        Ok(Some(update))
    }
}
