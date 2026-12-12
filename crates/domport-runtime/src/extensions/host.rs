//! Native registration and bundle compatibility. A bundle may narrow the
//! linked host table. It cannot add a method, choose a scope or claim a grant.
use super::generated::{self, MethodKey, MethodSpec};
use crate::contract::{Method, PolicyPort, PortError, PortResult, Principal};
use serde::Deserialize;
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Ios,
    Android,
}

impl Target {
    fn name(self) -> &'static str {
        match self {
            Self::Ios => "ios",
            Self::Android => "android",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Allowed,
    PolicyDenied,
    PermissionDenied,
}

#[derive(Debug, Clone, Copy)]
pub struct Registration {
    pub key: MethodKey,
    pub major: u32,
    pub minor: u32,
    /// Supplied by the host for this app, origin, account and scope only.
    pub access: Access,
}

pub struct Host {
    pub principal: Principal,
    pub target: Target,
    pub allow_test_probes: bool,
    pub registrations: Vec<Registration>,
    /// Additional dynamic document policy. A busy policy denies access.
    pub policy: Option<Rc<RefCell<dyn PolicyPort>>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Requirements {
    pub format: u32,
    pub features: Vec<Requirement>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Requirement {
    pub id: String,
    pub major: u32,
    pub min_minor: u32,
    pub methods: Vec<u32>,
    pub required: bool,
}

impl Requirements {
    pub fn parse(bytes: &[u8]) -> PortResult<Self> {
        let manifest: Self = serde_json::from_slice(bytes).map_err(|_| PortError::Invalid)?;
        manifest.validate()?;
        Ok(manifest)
    }

    fn validate(&self) -> PortResult<()> {
        if self.format != 1 {
            return Err(PortError::Incompatible);
        }
        let mut seen = HashSet::new();
        for feature in &self.features {
            let mut ids = HashSet::new();
            if feature.id.is_empty()
                || !feature.id.split('.').all(|part| {
                    part.starts_with(|c: char| c.is_ascii_lowercase())
                        && part
                            .bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                })
                || !seen.insert(&feature.id)
                || feature.major == 0
                || feature.methods.is_empty()
                || feature
                    .methods
                    .iter()
                    .any(|id| *id == 0 || !ids.insert(*id))
            {
                return Err(PortError::Invalid);
            }
        }
        Ok(())
    }
}

pub(super) struct Grant {
    pub spec: &'static MethodSpec,
    pub method: Method,
    pub compatible: bool,
    pub access: Access,
    // Allocated only on the first authorized call. Never sent to JS.
    pub handle: Option<u64>,
}

impl Host {
    /// Host-supplied configuration only. Calling this never executes JS, calls
    /// OS APIs, asks about permissions or grants access to ordinary URLs.
    pub fn check(&self, requirements: &Requirements) -> PortResult<()> {
        self.grants(requirements).map(|_| ())
    }

    pub(super) fn grants(
        &self,
        requirements: &Requirements,
    ) -> PortResult<HashMap<MethodKey, Grant>> {
        let p = &self.principal;
        let origin = Url::parse(&p.origin).map_err(|_| PortError::Denied)?;
        if !p.top_level
            || p.app.as_deref().is_none_or(|app| app.trim().is_empty())
            || origin.scheme() != "https"
            || origin.origin().ascii_serialization() != p.origin
        {
            return Err(PortError::Denied);
        }
        requirements.validate()?;
        let mut table = HashMap::new();
        for registration in &self.registrations {
            let spec = generated::METHODS
                .iter()
                .find(|m| m.key == registration.key)
                .ok_or(PortError::Invalid)?;
            if !spec.targets.contains(&self.target.name())
                || (spec.test_only && !self.allow_test_probes)
            {
                return Err(PortError::Denied);
            }
            if registration.major == 0
                || table
                    .insert((spec.capability, spec.id), (spec, registration))
                    .is_some()
            {
                return Err(PortError::Invalid);
            }
        }

        let mut grants = HashMap::new();
        for feature in &requirements.features {
            for id in &feature.methods {
                let Some(&(spec, registered)) = table.get(&(feature.id.as_str(), *id)) else {
                    if feature.required {
                        return Err(PortError::Incompatible);
                    }
                    continue;
                };
                let compatible = spec.major == feature.major
                    && registered.major == spec.major
                    && registered.minor >= feature.min_minor.max(spec.minor);
                if !compatible && feature.required {
                    return Err(PortError::Incompatible);
                }
                grants.insert(
                    spec.key,
                    Grant {
                        spec,
                        method: Method {
                            capability: spec.capability.into(),
                            major: spec.major,
                            min_minor: feature.min_minor.max(spec.minor),
                            method: spec.id,
                            scope: spec.scope.into(),
                        },
                        compatible,
                        access: registered.access,
                        handle: None,
                    },
                );
            }
        }
        Ok(grants)
    }
}
