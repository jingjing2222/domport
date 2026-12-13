//! Immutable signed release storage. The installer and the catalog use
//! separate locks. A slow install never blocks document resource reads.
mod catalog;
mod format;
mod install;
mod lease;
use crate::extensions::{Registration, Target};
pub(crate) use catalog::Exclusive;
pub use format::{Asset, Manifest, PACKAGE_LIMIT, Schema};
pub(crate) use format::{decode, hash, valid_digest};
pub use install::{Expected, InstallEvent, InstallMode};
pub use lease::Lease;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone)]
pub struct Config {
    pub app: String,
    pub channel: String,
    pub origin: String,
    pub mount: String,
    pub engine: String,
    pub abi: u32,
    pub target: Target,
    pub registrations: Vec<Registration>,
    pub signing_key: [u8; 32],
    pub approval_key: Option<[u8; 32]>,
    /// Device-local key from the host's private key store. Never in a package.
    pub local_key: [u8; 32],
    /// Exact full-file digest compiled into the host for its bundled fallback.
    pub bundle: Option<String>,
    pub quota: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Signature,
    Incompatible,
    Policy,
    Storage,
    Incomplete,
    Quota,
    Integrity,
    Downgrade,
    Schema,
    Quarantined,
    Missing,
    Stale,
    Cancelled,
    Busy,
}
pub type Result<T> = std::result::Result<T, Error>;
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "OTA {self:?}")
    }
}
impl std::error::Error for Error {}
impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::UnexpectedEof => Self::Incomplete,
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::Quota,
            io::ErrorKind::NotFound => Self::Missing,
            io::ErrorKind::WouldBlock => Self::Busy,
            _ => Self::Storage,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub digest: String,
    pub version: u32,
    pub schema: Schema,
    pub size: u64,
    pub index_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Staged,
    Stable,
    Previous,
    Bundled,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct State {
    pub bundled: Option<Release>,
    pub staged: Option<Release>,
    pub stable: Option<Release>,
    pub previous: Option<Release>,
    pub highest: u32,
    pub quarantine: std::collections::BTreeSet<String>,
    versions: BTreeMap<u32, (String, Schema)>,
    approval: Option<Vec<u8>>,
}
impl State {
    pub fn get(&self, role: Role) -> Option<&Release> {
        match role {
            Role::Staged => &self.staged,
            Role::Stable => &self.stable,
            Role::Previous => &self.previous,
            Role::Bundled => &self.bundled,
        }
        .as_ref()
    }
    fn retained(&self) -> impl Iterator<Item = &Release> {
        [Role::Staged, Role::Stable, Role::Previous, Role::Bundled]
            .into_iter()
            .filter_map(|r| self.get(r))
    }
    fn clear_staged(&mut self) {
        self.staged = None;
        self.approval = None;
    }
    fn remove(&mut self, digest: &str) {
        if self.staged.as_ref().is_some_and(|r| r.digest == digest) {
            self.clear_staged();
        }
        if self.stable.as_ref().is_some_and(|r| r.digest == digest) {
            self.stable = self.previous.take()
        }
        if self.previous.as_ref().is_some_and(|r| r.digest == digest) {
            self.previous = None
        }
        if self.bundled.as_ref().is_some_and(|r| r.digest == digest) {
            self.bundled = None
        }
    }
}

#[derive(Clone)]
pub struct Store {
    root: Arc<PathBuf>,
    config: Arc<Config>,
}
impl Store {
    /// The root is a private native application directory. Changes to engine
    /// compatibility are re-evaluated on each pin and never erase high-water
    /// or quarantine decisions for this app/channel.
    pub fn open(parent: impl AsRef<Path>, config: Config) -> Result<Self> {
        format::validate_config(&config)?;
        let scope =
            serde_json::to_vec(&(&config.app, &config.channel, &config.origin, &config.mount))
                .map_err(|_| Error::Invalid)?;
        let root = parent.as_ref().join(format::hash(&scope));
        catalog::prepare(&root)?;
        let this = Self {
            root: Arc::new(root),
            config: Arc::new(config),
        };
        this.recover()?;
        Ok(this)
    }
    pub fn registration(&self) -> &Config {
        &self.config
    }
    pub fn state(&self) -> Result<State> {
        self.with_state(false, |state| Ok(state.clone()))
    }
    fn file(&self, digest: &str) -> Result<PathBuf> {
        if !format::valid_digest(digest) {
            return Err(Error::Invalid);
        }
        Ok(self.root.join(format!("{digest}.dpk")))
    }
    fn now() -> Result<u64> {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .map_err(|_| Error::Policy)
    }
    fn check_staged(&self, state: &State) -> Result<()> {
        let Some(to) = state.staged.as_ref() else {
            return Ok(());
        };
        if to.version >= state.highest {
            return if state.approval.is_none() {
                Ok(())
            } else {
                Err(Error::Downgrade)
            };
        }
        // A signed exception never becomes a general permission to downgrade.
        // Check the exact current source, target, approval key and clock again
        // at each entry and immediately before committing a candidate.
        let proof = state.approval.as_deref().ok_or(Error::Downgrade)?;
        let (role, from) = if let Some(stable) = state.stable.as_ref() {
            (Role::Stable, stable)
        } else {
            (
                Role::Bundled,
                state.bundled.as_ref().ok_or(Error::Downgrade)?,
            )
        };
        format::Approval::verify(proof, &self.config, from, to, Self::now()?)?;
        self.acquire(role, from)?;
        Ok(())
    }
    fn prune_staged(&self, state: &mut State) -> bool {
        if self.check_staged(state).is_err() {
            state.clear_staged();
            return true;
        }
        false
    }
    pub fn promote(&self, lease: &Lease) -> Result<()> {
        if lease.role() != Role::Staged || !lease.belongs(self) {
            return Err(Error::Stale);
        }
        self.with_state(true, |state| {
            if state.staged.as_ref() != Some(lease.release()) {
                return Err(Error::Stale);
            }
            self.check_staged(state)?;
            // The binary may have changed or lost a capability since the
            // candidate was selected. Recheck the signed index under lock.
            self.acquire(Role::Staged, lease.release())?;
            state.previous = state.stable.take();
            state.stable = state.staged.take();
            state.approval = None;
            Ok(())
        })
    }
    /// A delayed report from a second surface cannot demote a version which
    /// another launch has already promoted, or quarantine a replacement.
    pub(crate) fn quarantine_staged(&self, release: &Release) -> Result<()> {
        self.with_state(true, |state| {
            if state.staged.as_ref() != Some(release) {
                return Err(Error::Stale);
            }
            state.clear_staged();
            state.quarantine.insert(release.digest.clone());
            Ok(())
        })
    }

    /// Journal names and locks are internal to this store's private scope.
    pub(crate) fn launch_lock(&self) -> Result<std::fs::File> {
        let file = catalog::open(&self.root.join("launch.lock"), true, false)?;
        catalog::lock_file(&file, libc::LOCK_EX)?;
        Ok(file)
    }
    pub(crate) fn launch_reader(&self) -> Result<std::fs::File> {
        catalog::open(&self.root.join("launch"), false, false)
    }
    pub(crate) fn replace_launch(&self, bytes: &[u8]) -> Result<()> {
        use std::io::Write;
        let temp = self.root.join("launch.new");
        catalog::discard(&temp)?;
        let mut file = catalog::open(&temp, true, true)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&temp, self.root.join("launch"))?;
        self.sync_dir()
    }

    /// Use only with positive startup-failure evidence or a failed integrity
    /// check. Exiting a document is not itself a failure.
    pub fn quarantine(&self, release: &Release) -> Result<()> {
        self.with_state(true, |state| {
            if !state.retained().any(|r| r == release) {
                return Err(Error::Stale);
            }
            state.remove(&release.digest);
            self.prune_staged(state);
            state.quarantine.insert(release.digest.clone());
            Ok(())
        })
    }
}
