//! Native boundary used by the development CLI. The linked host creates it
//! with an existing registration. Commands carry no paths, secrets or URLs.
use super::{LaunchRecord, Recovery, port};
use crate::{
    contract::{PortError, PortResult},
    updater::{Outcome, Update, Updater},
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Command {
    Status,
    Activate,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    format: u8,
    app: String,
    channel: String,
    account: String,
    command: Command,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status<'a> {
    app: &'a str,
    channel: &'a str,
    stable: Option<u32>,
    staged: Option<u32>,
    bundled: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer: Option<&'static str>,
    launches: Vec<LaunchRecord>,
}

pub struct Controller<'a> {
    gate: &'a Recovery,
    updater: Updater,
    account: String,
    job: Option<Update>,
}

impl<'a> Controller<'a> {
    pub fn new(gate: &'a Recovery, updater: Updater, account: String) -> PortResult<Self> {
        if account.is_empty() || account.len() > 128 || !updater.registered_with(&gate.store) {
            return Err(PortError::Denied);
        }
        Ok(Self {
            gate,
            updater,
            account,
            job: None,
        })
    }

    pub fn transfer(&self) -> Option<&Update> {
        self.job.as_ref()
    }

    pub fn dispatch(&mut self, request: &[u8]) -> PortResult<Vec<u8>> {
        if request.len() > 4096 {
            return Err(PortError::Invalid);
        }
        let request: Request = serde_json::from_slice(request).map_err(|_| PortError::Invalid)?;
        let config = self.gate.store.registration();
        if request.format != 1
            || request.app != config.app
            || request.channel != config.channel
            || request.account != self.account
        {
            return Err(PortError::Denied);
        }
        if matches!(request.command, Command::Activate) {
            // Activation requests acquisition for the next entry. A CLI
            // command cannot force a new document or mark a launch healthy.
            self.job = Some(self.updater.prefetch().map_err(|_| PortError::Io)?);
        }
        let transfer = match &self.job {
            None => "idle",
            Some(job) => match job.result() {
                None => "pending",
                Some(Ok(Outcome::Staged(_))) => "staged",
                Some(Ok(_)) => "current",
                Some(Err(_)) => "failed",
            },
        };
        snapshot(self.gate, Some(transfer))
    }
}

pub(super) fn snapshot(gate: &Recovery, transfer: Option<&'static str>) -> PortResult<Vec<u8>> {
    let config = gate.store.registration();
    let launches = gate.history()?;
    let state = gate.store.state().map_err(port)?;
    serde_json::to_vec(&Status {
        app: &config.app,
        channel: &config.channel,
        stable: state.stable.map(|r| r.version),
        staged: state.staged.map(|r| r.version),
        bundled: state.bundled.map(|r| r.version),
        transfer,
        launches,
    })
    .map_err(|_| PortError::Invalid)
}
