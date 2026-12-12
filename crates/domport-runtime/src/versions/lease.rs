use super::{
    Error, Manifest, Release, Result, Role, Store, catalog,
    format::{self, Index},
};
use crate::contract::ReleaseLease;
use std::{
    fs::File,
    os::unix::fs::FileExt,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

static TOKEN: AtomicU64 = AtomicU64::new(1);
#[derive(Debug)]
struct Running {
    file: File,
    root: Arc<PathBuf>,
    manifest: Manifest,
    release: Release,
    role: Role,
    token: u64,
    prefix: u64,
    reads: AtomicU64,
    bytes: AtomicU64,
}

/// Clone a lease for nested navigation and lazy imports. It never consults
/// the candidate pointer and it never upgrades to a newer release.
#[derive(Debug, Clone)]
pub struct Lease(Arc<Running>);
impl Lease {
    pub fn manifest(&self) -> &Manifest {
        &self.0.manifest
    }
    pub fn release(&self) -> &Release {
        &self.0.release
    }
    pub fn role(&self) -> Role {
        self.0.role
    }
    pub fn index_bytes(&self) -> u64 {
        self.0.prefix
    }
    pub fn reads(&self) -> (u64, u64) {
        (
            self.0.reads.load(Ordering::Relaxed),
            self.0.bytes.load(Ordering::Relaxed),
        )
    }
    pub fn identity(&self) -> ReleaseLease {
        let m = self.manifest();
        ReleaseLease {
            app: m.app.clone(),
            channel: m.channel.clone(),
            origin: m.origin.clone(),
            release: self.release().digest.clone(),
            token: self.0.token,
        }
    }
    /// Strict identity for an application registration. Reopening an identical
    /// directory may apply different trusted keys or registration permissions.
    pub(crate) fn pinned_by(&self, store: &Store) -> bool {
        Arc::ptr_eq(&self.0.root, &store.root)
    }
    pub(crate) fn belongs(&self, store: &Store) -> bool {
        self.0.root == store.root
            && self.manifest().engine == store.config.engine
            && self.manifest().abi == store.config.abi
    }
    /// Verify and return the same buffer. Never check one descriptor and
    /// then reopen a path to execute it. No unverified prefix escapes.
    pub fn read(&self, name: &str) -> Result<Vec<u8>> {
        let asset = self.manifest().asset(name).ok_or(Error::Missing)?;
        let mut contents = vec![0; asset.size as usize];
        if self.0.file.metadata()?.len() != self.0.release.size {
            return Err(Error::Integrity);
        }
        self.0.file.read_exact_at(&mut contents, asset.offset)?;
        if format::hash(&contents) != asset.sha256 {
            return Err(Error::Integrity);
        }
        #[cfg(feature = "startup-probe")]
        crate::startup_probe::record(
            "read",
            0,
            self.release().version as u64,
            Some(&asset.sha256),
        );
        self.0.reads.fetch_add(1, Ordering::Relaxed);
        self.0.bytes.fetch_add(asset.size, Ordering::Relaxed);
        Ok(contents)
    }
}

impl Store {
    pub(super) fn acquire(&self, role: Role, release: &Release) -> Result<Lease> {
        if role == Role::Bundled && self.config.bundle.as_ref() != Some(&release.digest) {
            return Err(Error::Incompatible);
        }
        let mut file = catalog::open(&self.file(&release.digest)?, false, false)?;
        catalog::lock_file(&file, libc::LOCK_SH | libc::LOCK_NB)?;
        if file.metadata()?.len() != release.size {
            return Err(Error::Integrity);
        }
        let index = Index::read(&mut file, &self.config)?;
        if index.total != release.size
            || index.manifest.version != release.version
            || index.manifest.schema != release.schema
            || format::hash(&index.bytes) != release.index_hash
        {
            return Err(Error::Integrity);
        }
        let token = TOKEN
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| Error::Quota)?;
        Ok(Lease(Arc::new(Running {
            file,
            root: self.root.clone(),
            manifest: index.manifest,
            release: release.clone(),
            role,
            token,
            prefix: index.bytes.len() as u64,
            reads: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
        })))
    }

    pub fn pin(&self) -> Result<Lease> {
        self.pin_first(&[Role::Staged, Role::Stable, Role::Previous, Role::Bundled])
    }
    pub fn pin_first(&self, roles: &[Role]) -> Result<Lease> {
        self.with_state(false, |state| {
            let mut last = Error::Missing;
            for &role in roles {
                let Some(r) = state.get(role) else { continue };
                if state.quarantine.contains(&r.digest) {
                    continue;
                }
                if role == Role::Staged
                    && let Err(error) = self.check_staged(state)
                {
                    last = error;
                    continue;
                }
                match self.acquire(role, r) {
                    Ok(lease) => return Ok(lease),
                    Err(e) => last = e,
                }
            }
            Err(last)
        })
    }
}
