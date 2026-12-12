use super::{Error, Result};
use crate::versions::{self, Expected, Store};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Channel {
    format: u32,
    app: String,
    channel: String,
    origin: String,
    mount: String,
    engine: String,
    abi: u32,
    version: u32,
    size: u64,
    sha256: String,
    // The field must be present. An ordinary release carries an explicit null.
    approval: serde_json::Value,
}

#[derive(Clone)]
pub(super) struct Validated {
    pub expected: Expected,
    pub etag: String,
}
impl Validated {
    pub fn local(&self, store: &Store) -> Result<bool> {
        match store.pin() {
            Ok(lease) => Ok(self.expected.matches(lease.release())),
            Err(versions::Error::Missing | versions::Error::Incompatible) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}

pub(super) struct Announcement {
    pub verified: Validated,
    pub approval: Option<Vec<u8>>,
}

pub(super) fn decode(bytes: &[u8], store: &Store) -> Result<Announcement> {
    let c = store.registration();
    let record: Channel = versions::decode(bytes, b"DPC1", &c.signing_key)?;
    if record.format != 1
        || record.app != c.app
        || record.channel != c.channel
        || record.origin != c.origin
        || record.mount != c.mount
    {
        return Err(versions::Error::Policy.into());
    }
    if record.engine != c.engine || record.abi != c.abi {
        return Err(versions::Error::Incompatible.into());
    }
    if !versions::valid_digest(&record.sha256)
        || record.version == 0
        || !(72..=versions::PACKAGE_LIMIT).contains(&record.size)
    {
        return Err(versions::Error::Invalid.into());
    }
    let approval = match record.approval {
        serde_json::Value::Null => None,
        serde_json::Value::String(s)
            if (144..=16384).contains(&s.len())
                && s.len() % 2 == 0
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            let bytes = (0..s.len())
                .step_by(2)
                .map(|offset| {
                    u8::from_str_radix(&s[offset..offset + 2], 16).map_err(|_| Error::Protocol)
                })
                .collect::<Result<Vec<_>>>()?;
            Some(bytes)
        }
        _ => return Err(versions::Error::Invalid.into()),
    };
    let expected = Expected {
        digest: record.sha256,
        version: record.version,
        size: record.size,
    };
    Ok(Announcement {
        verified: Validated {
            expected,
            etag: format!("\"{}\"", versions::hash(bytes)),
        },
        approval,
    })
}

impl Announcement {
    /// Reject obvious policy conflicts before transfer. The store repeats all
    /// checks under its catalog lock, including DPR1 signature, clock, exact
    /// source/destination, schema and per-OS extension registrations.
    pub fn may_download(&self, store: &Store) -> Result<()> {
        let state = store.state()?;
        let expected = &self.verified.expected;
        if state.quarantine.contains(&expected.digest) {
            return Err(versions::Error::Quarantined.into());
        }
        if expected.size > store.registration().quota {
            return Err(versions::Error::Quota.into());
        }
        if (expected.version < state.highest) != self.approval.is_some()
            || (self.approval.is_some() && store.registration().approval_key.is_none())
            || [state.bundled, state.stable, state.previous, state.staged]
                .iter()
                .flatten()
                .any(|release| release.version == expected.version && !expected.matches(release))
        {
            return Err(versions::Error::Downgrade.into());
        }
        Ok(())
    }
}
