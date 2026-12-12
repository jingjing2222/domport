use super::{
    Error, Release, Result, State, Store, catalog,
    format::{self, Index},
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
};

#[derive(Debug, Clone)]
pub struct Expected {
    pub digest: String,
    pub version: u32,
    pub size: u64,
}
impl Expected {
    pub fn matches(&self, r: &Release) -> bool {
        self.digest == r.digest && self.version == r.version && self.size == r.size
    }
}
#[derive(Debug, Clone)]
pub enum InstallMode {
    /// Requires the immutable digest registered by the native host.
    Bundled,
    Staged {
        expected: Expected,
        approval: Option<Vec<u8>>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallEvent {
    Opened,
    IndexVerified,
    Chunk,
    PayloadVerified,
    PayloadSynced,
    Published,
    CatalogWritten,
    CatalogSynced,
    Committed,
}

impl Store {
    /// Download workers may observe progress or request cancellation until
    /// commit. Observers run on the installing thread and must not reenter
    /// the store. Transfer and hashing never hold the catalog lock.
    pub fn install(&self, input: impl Read, mode: InstallMode) -> Result<Release> {
        self.install_observed(input, mode, |_| Ok(()))
    }
    pub fn install_observed(
        &self,
        mut input: impl Read,
        mode: InstallMode,
        mut observe: impl FnMut(InstallEvent) -> Result<()>,
    ) -> Result<Release> {
        let _writer = self.writer()?;
        let part = self.root.join("package.part");
        catalog::discard(&part)?;
        let result = (|| {
            observe(InstallEvent::Opened)?;
            let index = Index::read(&mut input, &self.config)?;
            if let InstallMode::Staged { expected, .. } = &mode
                && (expected.size != index.total
                    || expected.version != index.manifest.version
                    || !format::valid_digest(&expected.digest))
            {
                return Err(Error::Integrity);
            }
            observe(InstallEvent::IndexVerified)?;
            self.check_space(index.total)?;
            let mut file = catalog::open(&part, true, true)?;
            let mut bundle = Sha256::new();
            file.write_all(&index.bytes)?;
            bundle.update(&index.bytes);
            let mut block = vec![0u8; 64 * 1024];
            for asset in &index.manifest.files {
                let mut left = asset.size;
                let mut resource = Sha256::new();
                while left > 0 {
                    let size = left.min(block.len() as u64) as usize;
                    let slice = &mut block[..size];
                    input.read_exact(slice)?;
                    resource.update(&*slice);
                    bundle.update(&*slice);
                    file.write_all(slice)?;
                    left -= size as u64;
                    observe(InstallEvent::Chunk)?;
                }
                if format!("{:x}", resource.finalize()) != asset.sha256 {
                    return Err(Error::Integrity);
                }
            }
            if input.read(&mut [0])? != 0 {
                return Err(Error::Integrity);
            }
            let release = Release {
                digest: format!("{:x}", bundle.finalize()),
                version: index.manifest.version,
                schema: index.manifest.schema,
                size: index.total,
                index_hash: format::hash(&index.bytes),
            };
            match &mode {
                InstallMode::Bundled if self.config.bundle.as_ref() != Some(&release.digest) => {
                    return Err(Error::Policy);
                }
                InstallMode::Staged { expected, .. } if !expected.matches(&release) => {
                    return Err(Error::Integrity);
                }
                _ => (),
            }
            observe(InstallEvent::PayloadVerified)?;
            file.sync_all()?;
            observe(InstallEvent::PayloadSynced)?;
            let destination = self.file(&release.digest)?;
            // A repeated install must not unlink the inode locked by active
            // documents. Reuse a byte-identical file. Replacing a damaged
            // file requires an exclusive lock for the duration of publication.
            let (reuse, _exclusive) = match catalog::open(&destination, false, false) {
                Ok(mut existing) => {
                    let mut digest = Sha256::new();
                    let copied = std::io::copy(
                        &mut Read::by_ref(&mut existing).take(release.size + 1),
                        &mut digest,
                    )?;
                    if copied == release.size
                        && format!("{:x}", digest.finalize()) == release.digest
                    {
                        (true, None)
                    } else {
                        catalog::lock_file(&existing, libc::LOCK_EX | libc::LOCK_NB)?;
                        (false, Some(existing))
                    }
                }
                Err(Error::Missing) => (false, None),
                Err(e) => return Err(e),
            };
            let _lock = self.catalog_lock()?;
            let mut state = self.read_state()?;
            self.authorize(&mut state, &release, &mode)?;
            if reuse {
                catalog::discard(&part)?
            } else {
                fs::rename(&part, destination)?;
            }
            self.sync_dir()?;
            observe(InstallEvent::Published)?;
            self.save(&state, &mut observe)?;
            Ok(release)
        })();
        if result.is_err() {
            let _ = catalog::discard(&part);
        }
        result
    }

    fn check_space(&self, size: u64) -> Result<()> {
        let mut used = size;
        for entry in fs::read_dir(&*self.root)? {
            let entry = entry?;
            if entry.path().extension().is_some_and(|ext| ext == "dpk") {
                used = used
                    .checked_add(entry.metadata()?.len())
                    .ok_or(Error::Quota)?;
            }
        }
        if used > self.config.quota {
            return Err(Error::Quota);
        }
        Ok(())
    }

    fn authorize(&self, state: &mut State, r: &Release, mode: &InstallMode) -> Result<()> {
        if state.quarantine.contains(&r.digest) {
            return Err(Error::Quarantined);
        }
        if state
            .versions
            .get(&r.version)
            .is_some_and(|(digest, _)| *digest != r.digest)
        {
            return Err(Error::Downgrade);
        }
        self.prune_staged(state);
        if matches!(mode, InstallMode::Bundled) && r.version > state.highest {
            state.clear_staged();
        }
        if state.retained().any(|v| !r.schema.can_share(v.schema)) {
            return Err(Error::Schema);
        }
        // A long-running document can outlive both the stable and previous
        // slots. Its data schema still constrains upgrades until its last
        // shared lock closes. Readers cannot acquire new pins in this section.
        for (digest, schema) in state.versions.values() {
            if r.schema.can_share(*schema) {
                continue;
            }
            let file = match catalog::open(&self.file(digest)?, false, false) {
                Ok(file) => file,
                Err(Error::Missing) => continue,
                Err(e) => return Err(e),
            };
            match catalog::lock_file(&file, libc::LOCK_EX | libc::LOCK_NB) {
                Ok(()) => (),
                Err(Error::Busy) => return Err(Error::Schema),
                Err(e) => return Err(e),
            }
        }
        match mode {
            InstallMode::Bundled => state.bundled = Some(r.clone()),
            InstallMode::Staged { approval, .. } => {
                let current = state.stable.as_ref().or(state.bundled.as_ref());
                if current == Some(r) {
                    return Err(Error::Stale);
                }
                if approval.as_ref().is_some_and(|v| v.len() > 8192) {
                    return Err(Error::Invalid);
                }
                state.approval = approval.clone();
                state.staged = Some(r.clone());
            }
        }
        state
            .versions
            .insert(r.version, (r.digest.clone(), r.schema));
        state.highest = state.highest.max(r.version);
        self.check_staged(state)?;
        Ok(())
    }
}
