//! One bounded scratch file per registered application. The digest header
//! only selects a resume point. The store verifies every byte from scratch.
use super::{Error, Host, Result};
use crate::versions;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
};

const HEADER: u64 = 64;

pub(super) struct Partial(versions::Exclusive);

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
        Self::claim(file)
    }

    fn claim(file: File) -> Result<Self> {
        // Release the lock when this transfer finishes, even if a concurrent
        // process launch temporarily holds a duplicate of the descriptor.
        Ok(Self(versions::Exclusive::acquire(file, libc::LOCK_NB)?))
    }

    pub fn resume(&mut self, release: &versions::Expected) -> Result<u64> {
        self.0.file_mut().rewind()?;
        let length = self.0.file_mut().metadata()?.len();
        let mut digest = [0; HEADER as usize];
        if (HEADER..=release.size + HEADER).contains(&length) {
            self.0.file_mut().read_exact(&mut digest)?;
            if digest == release.digest.as_bytes() {
                self.0.file_mut().seek(SeekFrom::End(0))?;
                return Ok(length - HEADER);
            }
        }
        self.reset(release)?;
        Ok(0)
    }

    pub fn reset(&mut self, release: &versions::Expected) -> Result<()> {
        self.0.file_mut().set_len(0)?;
        self.0.file_mut().rewind()?;
        self.0.file_mut().write_all(release.digest.as_bytes())?;
        Ok(())
    }

    pub fn append(&mut self, bytes: &[u8]) -> Result<()> {
        self.0.file_mut().write_all(bytes)?;
        Ok(())
    }

    pub fn reader(&mut self) -> Result<&mut File> {
        self.0.file_mut().seek(SeekFrom::Start(HEADER))?;
        Ok(self.0.file_mut())
    }

    pub fn clear(&mut self) -> Result<()> {
        self.0.file_mut().set_len(0)?;
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn a_prefetch_hands_off_the_partial_even_while_a_duplicate_is_open() {
    let scratch = tempfile::NamedTempFile::new().unwrap();
    let acquire = || Partial::claim(scratch.reopen().unwrap());
    let mut first = acquire().unwrap();
    // Like a concurrent process launch before exec, this shares the open
    // file description. A separate open still must respect both owners.
    let inherited = first.reader().unwrap().try_clone().unwrap();
    assert!(matches!(
        acquire(),
        Err(Error::Store(versions::Error::Busy))
    ));
    drop(first);
    let next = acquire();
    // A completed transfer must release the file even before exec.
    assert!(next.is_ok());
    drop(inherited);
    assert!(matches!(
        acquire(),
        Err(Error::Store(versions::Error::Busy))
    ));
    drop(next);
    assert!(acquire().is_ok());
}
