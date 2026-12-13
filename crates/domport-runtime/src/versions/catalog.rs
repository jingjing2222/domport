use super::{Error, InstallEvent, Result, State, Store, format};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::Path,
};

const MAX_CATALOG: u64 = 4 << 20;
pub(super) fn prepare(dir: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(dir)?;
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(Error::Policy);
    }
    Ok(())
}
pub(super) fn open(path: &Path, write: bool, fresh: bool) -> Result<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(write)
        .create(write)
        .create_new(fresh)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = f.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(Error::Policy);
    }
    Ok(f)
}
pub(super) fn discard(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Use the same BSD advisory lock on Darwin and Android. File::try_lock
/// returns Unsupported on the pinned Android std build. Locks are attached
/// to open file descriptions and released by close, including process death.
pub(super) fn lock_file(file: &File, operation: libc::c_int) -> Result<()> {
    use std::os::fd::AsRawFd;
    loop {
        // SAFETY: the borrowed File owns this open descriptor across the
        // syscall. flock takes no pointers and does not consume ownership.
        if unsafe { libc::flock(file.as_raw_fd(), operation) } == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error.into());
        }
    }
}

/// Closing one descriptor only releases a flock when it is the last
/// reference. An unrelated concurrent spawn can still have a duplicate
/// until exec closes it. End the critical section explicitly in the owner.
/// A crash still releases the lock through normal kernel cleanup.
pub(crate) struct Exclusive {
    file: File,
    owner: u32,
}

impl Drop for Exclusive {
    fn drop(&mut self) {
        if self.owner == std::process::id() {
            let _ = lock_file(&self.file, libc::LOCK_UN);
        }
    }
}

impl Exclusive {
    pub(crate) fn acquire(file: File, options: libc::c_int) -> Result<Self> {
        lock_file(&file, libc::LOCK_EX | options)?;
        Ok(Self {
            file,
            owner: std::process::id(),
        })
    }

    pub(crate) fn file_mut(&mut self) -> &mut File {
        &mut self.file
    }
}

fn exclusive(path: &Path, options: libc::c_int) -> Result<Exclusive> {
    Exclusive::acquire(open(path, true, false)?, options)
}

impl Store {
    pub(super) fn sync_dir(&self) -> Result<()> {
        File::open(&*self.root)?.sync_all()?;
        Ok(())
    }
    pub(super) fn writer(&self) -> Result<Exclusive> {
        exclusive(&self.root.join("install.lock"), libc::LOCK_NB)
    }
    pub(super) fn catalog_lock(&self) -> Result<Exclusive> {
        exclusive(&self.root.join("catalog.lock"), 0)
    }
    fn authenticator(&self) -> Result<Hmac<Sha256>> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(&self.config.local_key).map_err(|_| Error::Policy)?;
        mac.update(b"domport catalog v1\0");
        let scope = self
            .root
            .file_name()
            .ok_or(Error::Invalid)?
            .as_encoded_bytes();
        mac.update(scope);
        Ok(mac)
    }
    pub(super) fn read_state(&self) -> Result<State> {
        let path = self.root.join("catalog");
        let file = open(&path, false, false)?;
        let mut data = Vec::new();
        file.take(MAX_CATALOG + 1).read_to_end(&mut data)?;
        if data.len() < 32 || data.len() as u64 > MAX_CATALOG {
            return Err(Error::Integrity);
        }
        let (tag, json) = data.split_at(32);
        let mut mac = self.authenticator()?;
        mac.update(json);
        mac.verify_slice(tag).map_err(|_| Error::Integrity)?;
        serde_json::from_slice(json).map_err(|_| Error::Integrity)
    }
    pub(super) fn save(
        &self,
        state: &State,
        observe: &mut impl FnMut(InstallEvent) -> Result<()>,
    ) -> Result<()> {
        let bytes = serde_json::to_vec(state).map_err(|_| Error::Invalid)?;
        if bytes.len() + 32 > MAX_CATALOG as usize {
            return Err(Error::Quota);
        }
        let mut mac = self.authenticator()?;
        mac.update(&bytes);
        let tmp = self.root.join("catalog.new");
        discard(&tmp)?;
        let mut f = open(&tmp, true, true)?;
        f.write_all(&mac.finalize().into_bytes())?;
        f.write_all(&bytes)?;
        observe(InstallEvent::CatalogWritten)?;
        f.sync_all()?;
        observe(InstallEvent::CatalogSynced)?;
        fs::rename(tmp, self.root.join("catalog"))?;
        self.sync_dir()?;
        // This event is post-commit. Cancellation can only win before rename.
        let _ = observe(InstallEvent::Committed);
        Ok(())
    }
    pub(super) fn with_state<T>(
        &self,
        write: bool,
        f: impl FnOnce(&mut State) -> Result<T>,
    ) -> Result<T> {
        let _lock = self.catalog_lock()?;
        let mut state = self.read_state()?;
        let result = f(&mut state)?;
        if write {
            self.save(&state, &mut |_| Ok(()))?;
        }
        Ok(result)
    }

    pub(super) fn recover(&self) -> Result<()> {
        // Readers may enter during a separate background transfer. A busy
        // writer still owns its temporary file, so leave that file alone.
        let writer = match self.writer() {
            Ok(f) => Some(f),
            Err(Error::Busy) => None,
            Err(e) => return Err(e),
        };
        let _lock = self.catalog_lock()?;
        let mut state = match self.read_state() {
            Ok(s) => s,
            Err(Error::Missing) => {
                // Never silently recreate the rollback ledger after deletion.
                if self.root.join("initialized").try_exists()? {
                    return Err(Error::Integrity);
                }
                let initial = State::default();
                self.save(&initial, &mut |_| Ok(()))?;
                initial
            }
            Err(e) => return Err(e),
        };
        let marker = self.root.join("initialized");
        if !marker.try_exists()? {
            open(&marker, true, true)?.sync_all()?;
            self.sync_dir()?;
        }
        discard(&self.root.join("catalog.new"))?;
        if state
            .bundled
            .as_ref()
            .is_some_and(|b| Some(&b.digest) != self.config.bundle.as_ref())
        {
            state.bundled = None;
            self.save(&state, &mut |_| Ok(()))?;
        }
        if self.prune_staged(&mut state) {
            self.save(&state, &mut |_| Ok(()))?;
        }
        if writer.is_some() {
            discard(&self.root.join("package.part"))?;
            self.collect(&state)?;
        }
        Ok(())
    }
    fn collect(&self, state: &State) -> Result<usize> {
        let mut reclaimed = 0;
        for entry in fs::read_dir(&*self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(digest) = name.to_str().and_then(|n| n.strip_suffix(".dpk")) else {
                continue;
            };
            if !format::valid_digest(digest) || state.retained().any(|r| r.digest == digest) {
                continue;
            }
            let file = open(&entry.path(), false, false)?;
            match lock_file(&file, libc::LOCK_EX | libc::LOCK_NB) {
                Ok(()) => {
                    discard(&entry.path())?;
                    reclaimed += 1;
                }
                Err(Error::Busy) => continue,
                Err(e) => return Err(e),
            }
        }
        if reclaimed > 0 {
            self.sync_dir()?
        }
        Ok(reclaimed)
    }
    /// Keep immutable package files locked by any live document, even in
    /// another process. No in-memory lease count is persisted across crashes.
    pub fn collect_unused(&self) -> Result<usize> {
        let _writer = self.writer()?;
        self.with_state(false, |state| self.collect(state))
    }
}

#[cfg(test)]
#[test]
fn a_duplicate_descriptor_cannot_extend_a_completed_install() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("install.lock");
    let writer = exclusive(&path, libc::LOCK_NB).unwrap();
    // Like an inherited descriptor between fork and exec, this shares
    // the open file description and therefore the kernel's flock.
    let inherited = writer.file.try_clone().unwrap();
    assert!(matches!(exclusive(&path, libc::LOCK_NB), Err(Error::Busy)));
    drop(writer);
    let next = exclusive(&path, libc::LOCK_NB);
    // The new writer must enter while the inherited descriptor is live.
    assert!(next.is_ok());
    drop(inherited);
    assert!(matches!(exclusive(&path, libc::LOCK_NB), Err(Error::Busy)));
    drop(next);
    assert!(exclusive(&path, libc::LOCK_NB).is_ok());
}
