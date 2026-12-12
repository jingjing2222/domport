//! One bounded scratch file per registered application. The digest header
//! only selects a resume point. The store verifies every byte from scratch.
use super::{Error, Host, Result};
use crate::versions;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
};

const HEADER: u64 = 64;

pub(super) struct Partial(File);

impl Partial {
    pub fn open(host: &Host) -> Result<Self> {
        let config = host.store.registration();
        let scope =
            serde_json::to_vec(&(&config.app, &config.channel, &config.origin, &config.mount))
                .map_err(|_| Error::Configuration)?;
        let directory = &host.options.cache;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
        if !fs::symlink_metadata(directory)?.is_dir() {
            return Err(versions::Error::Policy.into());
        }
        let path = directory.join(format!("{}.partial", versions::hash(&scope)));
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(versions::Error::Policy.into());
        }
        // File::try_lock is unsupported by the pinned Android standard library.
        // SAFETY: flock borrows the open descriptor and retains no pointer.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(Self(file))
    }

    pub fn resume(&mut self, release: &versions::Expected) -> Result<u64> {
        self.0.rewind()?;
        let length = self.0.metadata()?.len();
        let mut digest = [0; HEADER as usize];
        if (HEADER..=release.size + HEADER).contains(&length) {
            self.0.read_exact(&mut digest)?;
            if digest == release.digest.as_bytes() {
                self.0.seek(SeekFrom::End(0))?;
                return Ok(length - HEADER);
            }
        }
        self.reset(release)?;
        Ok(0)
    }

    pub fn reset(&mut self, release: &versions::Expected) -> Result<()> {
        self.0.set_len(0)?;
        self.0.rewind()?;
        self.0.write_all(release.digest.as_bytes())?;
        Ok(())
    }

    pub fn append(&mut self, bytes: &[u8]) -> Result<()> {
        self.0.write_all(bytes)?;
        Ok(())
    }

    pub fn reader(&mut self) -> Result<&mut File> {
        self.0.seek(SeekFrom::Start(HEADER))?;
        Ok(&mut self.0)
    }

    pub fn clear(&mut self) -> Result<()> {
        self.0.set_len(0)?;
        Ok(())
    }
}
