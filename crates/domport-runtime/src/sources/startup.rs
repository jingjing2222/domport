use crate::{
    contract::{DocumentId, LaunchSignal, PortResult},
    versions::Lease,
};

/// Native registration policy for explicit entries and verified launch proofs.
pub trait StartupGate {
    fn pin(&self, document: DocumentId) -> PortResult<Lease>;
    fn signal(
        &self,
        document: DocumentId,
        lease: &Lease,
        signal: LaunchSignal,
        meaningful_body: bool,
    ) -> PortResult<()>;
}
