use super::*;
use crate::{
    extensions::{Access, Registration, Target, generated},
    storage::Database,
    versions::{self, Config},
};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Method {
    capability: String,
    id: u32,
    major: u32,
    minor: u32,
    access: String,
}
impl Method {
    fn resolve(&self) -> PortResult<Registration> {
        let spec = generated::METHODS
            .iter()
            .find(|v| v.capability == self.capability && v.id == self.id)
            .ok_or(PortError::Unsupported)?;
        if spec.test_only || self.major != spec.major || self.minor > spec.minor {
            return Err(PortError::Denied);
        }
        let access = match self.access.as_str() {
            "allowed" => Access::Allowed,
            "policyDenied" => Access::PolicyDenied,
            "permissionDenied" => Access::PermissionDenied,
            _ => return Err(PortError::Invalid),
        };
        Ok(Registration {
            key: spec.key,
            major: self.major,
            minor: self.minor,
            access,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    format: u32,
    app: String,
    channel: String,
    origin: String,
    mount: String,
    account: String,
    engine: String,
    abi: u32,
    target: String,
    registrations: Vec<Method>,
    signing_key: String,
    approval_key: Option<String>,
    local_key: String,
    bundle: Option<String>,
    bundled_path: Option<PathBuf>,
    quota: u64,
    directory: PathBuf,
    endpoint: Option<String>,
    loopback_ca: Option<String>,
}

pub(super) fn digest(s: &str) -> PortResult<[u8; 32]> {
    if !versions::valid_digest(s) {
        return Err(PortError::Invalid);
    }
    let mut bytes = [0; 32];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|_| PortError::Invalid)?;
    }
    Ok(bytes)
}
impl Application {
    pub fn from_json(bytes: &[u8], allow_test_ca: bool) -> PortResult<Self> {
        if bytes.len() > 128 * 1024 {
            return Err(PortError::Quota);
        }
        let input: Input = serde_json::from_slice(bytes).map_err(|_| PortError::Invalid)?;
        if input.format != 1
            || !input.directory.is_absolute()
            || input.quota == 0
            || input.bundle.is_some() != input.bundled_path.is_some()
            || input
                .bundled_path
                .as_ref()
                .is_some_and(|p| !p.is_absolute())
            || input.loopback_ca.is_some() && (!allow_test_ca || input.endpoint.is_none())
        {
            return Err(PortError::Invalid);
        }
        let target = match input.target.as_str() {
            "android" if !cfg!(target_os = "ios") => Target::Android,
            "ios" if !cfg!(target_os = "android") => Target::Ios,
            _ => return Err(PortError::Incompatible),
        };
        ApplicationPolicy::new(&input.app, &input.channel, &input.origin, &input.account)?;
        let config = Config {
            app: input.app,
            channel: input.channel,
            origin: input.origin,
            mount: input.mount,
            engine: input.engine,
            abi: input.abi,
            target,
            registrations: input
                .registrations
                .iter()
                .map(Method::resolve)
                .collect::<PortResult<_>>()?,
            signing_key: digest(&input.signing_key)?,
            approval_key: input.approval_key.as_deref().map(digest).transpose()?,
            local_key: digest(&input.local_key)?,
            bundle: input.bundle,
            quota: input.quota,
        };
        let store = Store::open(&input.directory, config).map_err(port)?;
        let profile = Profile::new(
            Database::open(input.directory.join("web.sqlite"))?,
            "installed",
        )?;
        let updater = input
            .endpoint
            .map(|endpoint| {
                let mut opts = updater::Options::new(endpoint, input.directory.join("updates"));
                opts.loopback_ca = input.loopback_ca.map(String::into_bytes);
                updater::Updater::new(store.clone(), opts).map_err(|_| PortError::Invalid)
            })
            .transpose()?;
        Self::new(store, input.account, input.bundled_path, profile, updater)
    }
}
