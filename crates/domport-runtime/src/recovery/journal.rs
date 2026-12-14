//! Crash decisions are durable before quarantine. The authenticated catalog
//! and journal are each atomic. Replaying their boundary is idempotent.
use super::{Action, LaunchRecord, LaunchTicket};
use crate::{
    contract::DocumentId,
    versions::{Error, Release, Result, Store},
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{collections::VecDeque, fs::File, io::Read};

const LIMIT: u64 = 512 * 1024;
const HISTORY: usize = 128;
const MAX_ATTEMPTS: usize = 256;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    ticket: LaunchTicket,
    surface: u64,
    generation: u64,
    release: Release,
    failed: bool,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    sequence: u64,
    pending: Vec<Pending>,
    history: VecDeque<LaunchRecord>,
}
pub(super) struct Journal<'a> {
    store: &'a Store,
    data: Ledger,
    _guard: File,
}

fn mac(store: &Store, domain: &[u8]) -> Result<Hmac<Sha256>> {
    let c = store.registration();
    let mut mac = Hmac::<Sha256>::new_from_slice(&c.local_key).map_err(|_| Error::Policy)?;
    mac.update(domain);
    for field in [&c.app, &c.channel, &c.origin, &c.mount] {
        mac.update(&(field.len() as u64).to_le_bytes());
        mac.update(field.as_bytes());
    }
    Ok(mac)
}

impl<'a> Journal<'a> {
    pub fn open(store: &'a Store) -> Result<Self> {
        let guard = store.launch_lock()?;
        let data = match store.launch_reader() {
            Err(Error::Missing) => Ledger::default(),
            Err(err) => return Err(err),
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(LIMIT + 1).read_to_end(&mut bytes)?;
                if bytes.len() < 32 || bytes.len() as u64 > LIMIT {
                    return Err(Error::Integrity);
                }
                let (tag, body) = bytes.split_at(32);
                let mut auth = mac(store, b"domport launch v1\0")?;
                auth.update(body);
                auth.verify_slice(tag).map_err(|_| Error::Integrity)?;
                serde_json::from_slice(body).map_err(|_| Error::Integrity)?
            }
        };
        let mut journal = Self {
            store,
            data,
            _guard: guard,
        };
        journal.replay()?;
        Ok(journal)
    }
    pub fn save(&self) -> Result<()> {
        let bytes = serde_json::to_vec(&self.data).map_err(|_| Error::Invalid)?;
        if bytes.len() + 32 > LIMIT as usize {
            return Err(Error::Quota);
        }
        let mut auth = mac(self.store, b"domport launch v1\0")?;
        auth.update(&bytes);
        let mut signed = auth.finalize().into_bytes().to_vec();
        signed.extend_from_slice(&bytes);
        self.store.replace_launch(&signed)
    }
    pub fn log(&mut self, doc: DocumentId, version: u32, action: Action) -> Result<()> {
        self.data.sequence = self.data.sequence.checked_add(1).ok_or(Error::Quota)?;
        if self.data.history.len() >= HISTORY {
            self.data.history.pop_front();
        }
        self.data.history.push_back(LaunchRecord {
            sequence: self.data.sequence,
            surface: doc.surface,
            generation: doc.generation,
            version,
            action,
        });
        Ok(())
    }
    pub fn history(&self) -> Vec<LaunchRecord> {
        self.data.history.iter().cloned().collect()
    }
    pub fn track(&mut self, doc: DocumentId, release: &Release) -> Result<LaunchTicket> {
        // A newer package invalidates outstanding notifications for a
        // superseded attempt. No missing notification is treated as a crash.
        self.data.pending.retain(|p| p.release == *release);
        if self.data.pending.len() >= MAX_ATTEMPTS {
            // Old unreported terminations eventually lose diagnostic history.
            self.data.pending.remove(0);
        }
        let mut ticket = mac(self.store, b"domport launch ticket v1\0")?;
        ticket.update(&self.data.sequence.to_le_bytes());
        ticket.update(&doc.surface.to_le_bytes());
        ticket.update(&doc.generation.to_le_bytes());
        ticket.update(release.digest.as_bytes());
        let mut nonce = [0u8; 16];
        File::open("/dev/urandom")?.read_exact(&mut nonce)?;
        ticket.update(&nonce);
        let ticket = LaunchTicket(format!("{:x}", ticket.finalize().into_bytes()));
        self.data.pending.push(Pending {
            ticket: ticket.clone(),
            surface: doc.surface,
            generation: doc.generation,
            release: release.clone(),
            failed: false,
        });
        Ok(ticket)
    }
    pub fn retire(&mut self, ticket: Option<&LaunchTicket>) {
        if let Some(ticket) = ticket {
            self.data.pending.retain(|p| &p.ticket != ticket);
        }
    }
    pub fn fail(&mut self, ticket: &LaunchTicket, cause: Action) -> Result<()> {
        let pending = self
            .data
            .pending
            .iter_mut()
            .find(|p| &p.ticket == ticket)
            .ok_or(Error::Stale)?;
        pending.failed = true;
        let doc = DocumentId {
            surface: pending.surface,
            generation: pending.generation,
        };
        let version = pending.release.version;
        self.log(doc, version, cause)?;
        self.save()
    }
    pub fn reject(
        &mut self,
        doc: DocumentId,
        release: &Release,
        ticket: Option<&LaunchTicket>,
    ) -> Result<()> {
        // Explicit initialization failure remains conclusive even when a
        // background transition has already retired the diagnostic receipt.
        let ticket = match ticket.filter(|t| self.data.pending.iter().any(|p| &p.ticket == *t)) {
            Some(ticket) => ticket.clone(),
            None if self.store.state()?.staged.as_ref() == Some(release) => {
                self.track(doc, release)?
            }
            None => {
                self.log(doc, release.version, Action::Superseded)?;
                return self.save();
            }
        };
        self.fail(&ticket, Action::StartupFailed)?;
        self.replay()
    }
    pub fn replay(&mut self) -> Result<()> {
        while let Some(index) = self.data.pending.iter().position(|p| p.failed) {
            let record = self.data.pending.remove(index);
            let doc = DocumentId {
                surface: record.surface,
                generation: record.generation,
            };
            let action = match self.store.quarantine_staged(&record.release) {
                Ok(()) => Action::Quarantined,
                Err(Error::Stale)
                    if self
                        .store
                        .state()?
                        .quarantine
                        .contains(&record.release.digest) =>
                {
                    Action::Quarantined
                }
                Err(Error::Stale) => Action::Superseded,
                Err(err) => return Err(err),
            };
            self.log(doc, record.release.version, action)?;
            self.save()?;
        }
        Ok(())
    }
}
